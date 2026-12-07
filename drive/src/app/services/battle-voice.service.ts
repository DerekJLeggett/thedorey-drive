/**
 * The drive's spoken battle assistant.
 *
 * A driver can press Voice (or V) and ask about the fight without looking away
 * from the road: "how much paint have I got", "who's near me", "who hit me",
 * "is the phoenix up". The answer is arithmetic over the room's own snapshot
 * (`battle-voice.util`), so it costs no model turn and cannot invent a fact the
 * scoreboard disagrees with.
 *
 * Listening has two arms, because the page has two homes. In a plain browser
 * the Web Speech API hears one utterance (Chrome/Edge; the hosted page is
 * HTTPS). Inside the desktop shell there is no speech service in WebKitGTK, so
 * the microphone is captured here and the shell's own whisper install
 * transcribes it — the same path the app's global assistant uses.
 *
 * Speaking is the mirror: the shell's TTS on the box, `speechSynthesis` in a
 * browser. Alerts are pushed by the room's splats, not polled: being tagged,
 * being wrecked and the phoenix rising are exactly the moments a driver would
 * otherwise learn from a glance at the corner of the screen.
 */
import { Injectable, effect, inject, signal } from '@angular/core';

import { PHOENIX_ROOM_ID } from '../components/drive/phoenix-model';
import { NativeBridgeService } from './native-bridge.service';
import { MultiplayerService } from './multiplayer.service';
import {
  battleAnswer,
  battleName,
  parseBattleIntent,
} from './battle-voice.util';
import type { BattleState } from './battle-voice.util';
import { isSleepPhrase, stripWakePhrase, wakeGreeting } from './voice-wake';

/** Alerts are on unless this is '0'; the choice is per browser, like the drive's own. */
const MUTED_KEY = 'thedorey.drive.battle.voice';
/** A question clip is this long; the shell transcribes fixed-length PCM. */
const QUESTION_MS = 6_000;
/** The shell's whisper wants 16 kHz mono. */
const SHELL_SAMPLE_RATE = 16_000;
/** Two alerts closer than this are one event to a driver. */
const ALERT_GAP_MS = 4_000;
/** How long a bare "Hey Dorey" keeps the next utterance a command. */
const AWAKE_WINDOW_MS = 20_000;
/** A spoken answer can be at most this long, and still be fresh in the air. */
const ECHO_TAIL_MS = 12_000;

interface RecognitionResult {
  0?: { transcript?: string };
  isFinal?: boolean;
}

interface RecognitionEvent {
  resultIndex: number;
  results: { length: number; [index: number]: RecognitionResult | undefined };
}

interface RecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type RecognitionCtor = new () => RecognitionLike;

function readMuted(): boolean {
  try {
    return localStorage.getItem(MUTED_KEY) === '0';
  } catch {
    return false;
  }
}

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const scope = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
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

/** Linear resample; whisper only needs 16 kHz of a 44.1/48 kHz capture. */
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

@Injectable({ providedIn: 'root' })
export class BattleVoiceService {
  private readonly multiplayer = inject(MultiplayerService);
  private readonly bridge = inject(NativeBridgeService);
  private readonly desktop = this.bridge.isDesktop;
  private readonly micAvailable =
    typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  /** Whether a question can be heard here at all. */
  readonly canAsk = signal(this.desktop ? this.micAvailable : recognitionCtor() !== null);
  readonly listening = signal(false);
  readonly transcribing = signal(false);
  readonly lastHeard = signal('');
  readonly lastAnswer = signal('');
  readonly alertsMuted = signal(readMuted());
  /**
   * The hosted page's hands-free loop. The desktop app does not need one: its
   * global "Hey Dorey" assistant already owns the microphone there, and battle
   * questions are routed into this page (see `voice-battle-question`).
   */
  readonly handsFree = signal(false);
  readonly canListen = signal(!this.desktop && recognitionCtor() !== null);

  private handsFreeRecognition: RecognitionLike | null = null;
  private handsFreeTimer: ReturnType<typeof setTimeout> | null = null;
  private awakeUntilMs = 0;
  private handsFreeFailures = 0;
  private lastSpokeAtMs = 0;

  private recognition: RecognitionLike | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAnswerText = '';
  private lastAlertAtMs = 0;
  private seeded = false;
  private lastSplatId = 0;
  private phoenixWasAloft = false;

  constructor() {
    // The desktop shell's global assistant hears "Hey Dorey" with its own
    // whisper loop and dispatches the words it stripped here. That is the only
    // wake word the app needs; the hosted page runs its own loop below.
    if (typeof window !== 'undefined') {
      window.addEventListener('voice-battle-question', this.onGlobalQuestion);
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
        this.phoenixWasAloft = false;
        return;
      }

      if (!this.seeded) {
        this.seeded = true;
        this.lastSplatId = splats.reduce((best, splat) => Math.max(best, splat.id), 0);
        this.phoenixWasAloft = players.some((player) => player.id === PHOENIX_ROOM_ID);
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
          const health = Math.max(0, Math.round(self?.health ?? 0));
          this.announce(
            health <= 0
              ? `You are wrecked by ${this.nameOf(tagged.shooter)}.`
              : `Tagged by ${this.nameOf(tagged.shooter)}. ${health} paint left.`,
          );
        }
      }

      const aloft = players.some((player) => player.id === PHOENIX_ROOM_ID);
      if (aloft !== this.phoenixWasAloft) {
        this.phoenixWasAloft = aloft;
        this.announce(
          aloft
            ? 'The phoenix is aloft. Every hit it lands costs you a point.'
            : 'The phoenix is down.',
        );
      }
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
    this.askTheBrowser();
  }

  /** Alerts on/off, spoken so a press confirms itself. */
  toggleAlerts(): void {
    this.setMuted(!this.alertsMuted());
  }

  /** The hosted page's "Hey Dorey" loop, on demand and never by default. */
  toggleHandsFree(): void {
    if (this.handsFree()) {
      this.stopHandsFree('Hands-free off.');
      return;
    }
    const Ctor = recognitionCtor();
    if (!Ctor) {
      this.speakAnswer('This browser cannot listen for “Hey Dorey”. Chrome or Edge can.');
      return;
    }
    this.handsFreeFailures = 0;
    this.awakeUntilMs = 0;
    this.handsFree.set(true);
    this.startHandsFree(Ctor);
    this.speakAnswer('Hands-free on. Say “Hey Dorey”, then your question.');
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

  private startHandsFree(Ctor: RecognitionCtor): void {
    if (!this.handsFree()) {
      return;
    }
    const recognition = new Ctor();
    this.handsFreeRecognition = recognition;
    recognition.lang = 'en-US';
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onresult = (event) => {
      this.handsFreeFailures = 0;
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (!result?.isFinal) {
          continue;
        }
        const heard = (result[0]?.transcript ?? '').trim();
        if (heard) {
          this.routeWakeWord(heard);
        }
      }
    };
    recognition.onerror = (event) => {
      const code = event?.error ?? 'unknown';
      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
        this.handsFree.set(false);
        this.handsFreeRecognition = null;
        this.speakAnswer(
          code === 'audio-capture'
            ? 'No microphone was found, so hands-free is off.'
            : 'The microphone is blocked, so hands-free is off.',
        );
        return;
      }
      if (code !== 'no-speech') {
        this.handsFreeFailures += 1;
      }
    };
    recognition.onend = () => {
      if (this.handsFreeRecognition !== recognition) {
        return;
      }
      this.handsFreeRecognition = null;
      if (!this.handsFree()) {
        return;
      }
      const delay = Math.min(500 * 2 ** this.handsFreeFailures, 8_000);
      this.handsFreeTimer = setTimeout(() => this.startHandsFree(Ctor), delay);
    };

    try {
      recognition.start();
    } catch {
      this.handsFreeRecognition = null;
      this.handsFreeFailures += 1;
      this.handsFreeTimer = setTimeout(() => this.startHandsFree(Ctor), 2_000);
    }
  }

  private stopHandsFree(message?: string): void {
    const wasOn = this.handsFree();
    this.handsFree.set(false);
    this.awakeUntilMs = 0;
    if (this.handsFreeTimer) {
      clearTimeout(this.handsFreeTimer);
      this.handsFreeTimer = null;
    }
    const recognition = this.handsFreeRecognition;
    this.handsFreeRecognition = null;
    try {
      recognition?.abort();
    } catch {
      // Already stopped.
    }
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

  /** The global assistant's routed battle question (desktop hands-free). */
  private readonly onGlobalQuestion = (event: Event): void => {
    const heard = (event as CustomEvent<{ transcript?: string }>).detail?.transcript ?? '';
    if (!heard || this.echoesAnswer(heard)) {
      return;
    }
    this.handle(heard);
  };

  /**
   * Is this transcript just the answer still in the air?
   *
   * An always-on microphone hears the speaker, and an answer that names the
   * phoenix would otherwise ask about it again for ever. A generous tail plus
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

  private askTheBrowser(): void {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      this.speakAnswer(
        'This browser cannot hear questions — Chrome or Edge can. The alerts still speak.',
      );
      return;
    }
    const recognition = new Ctor();
    this.recognition = recognition;
    recognition.lang = 'en-US';
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (this.stopTimer) {
        clearTimeout(this.stopTimer);
        this.stopTimer = null;
      }
      this.listening.set(false);
      if (this.recognition === recognition) {
        this.recognition = null;
      }
    };

    recognition.onresult = (event) => {
      const result = event.results[event.resultIndex] ?? event.results[0];
      const heard = (result?.[0]?.transcript ?? '').trim();
      finish();
      if (heard) {
        this.handle(heard);
      } else {
        this.speakAnswer('I did not catch that.');
      }
    };
    recognition.onerror = (event) => {
      finish();
      const code = event?.error ?? 'unknown';
      this.speakAnswer(
        code === 'not-allowed' || code === 'service-not-allowed'
          ? 'The microphone is blocked. Allow it, then press Voice again.'
          : code === 'no-speech'
            ? 'I did not hear a question.'
            : `The microphone failed (${code}).`,
      );
    };
    recognition.onend = () => finish();

    this.listening.set(true);
    try {
      recognition.start();
    } catch {
      finish();
      this.speakAnswer('The microphone did not start.');
      return;
    }
    this.stopTimer = setTimeout(() => {
      try {
        recognition.stop();
      } catch {
        // Already stopped: finish() below is what matters.
      }
      finish();
    }, 8_000);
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

  /** Record a fixed-length question and return it as 16 kHz PCM. */
  private async recordQuestion(): Promise<{ pcm: string; rate: number } | null> {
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
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const merged = new Float32Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      return {
        pcm: pcm16Base64(resample(merged, rate, SHELL_SAMPLE_RATE)),
        rate: SHELL_SAMPLE_RATE,
      };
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

  private handle(heard: string): void {
    this.lastHeard.set(heard);
    const intent = parseBattleIntent(heard);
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

  private nameOf(id: string): string {
    return battleName(this.battleState(), id);
  }

  private battleState(): BattleState {
    return {
      selfId: this.multiplayer.playerId(),
      players: this.multiplayer.players(),
      splats: this.multiplayer.splats(),
      phoenixId: PHOENIX_ROOM_ID,
    };
  }
}
