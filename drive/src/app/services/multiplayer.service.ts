import { Injectable, computed, inject, signal } from '@angular/core';

import { NativeBridgeService } from './native-bridge.service';

/** The room's port, matching `multiplayer::DEFAULT_PORT` in the shell. */
const ROOM_PORT = 8782;
/** How long a lobby's `/status` read may take before it is "could not read". */
const ROOM_PREVIEW_TIMEOUT_MS = 4_000;
/**
 * Hostnames that name THIS machine or the app's own virtual host rather than
 * somewhere on the network. WebView2 serves a packaged build from
 * `http://tauri.localhost`, which no resolver outside the app knows.
 */
const LOCAL_ROOM_HOSTS = new Set(['tauri.localhost', 'localhost', '127.0.0.1', '::1', '[::1]']);

export interface MultiplayerPoint {
  lat: number;
  lon: number;
}

/** How a player joined the room: on the road, or in the air. */
export type MultiplayerMode = 'drive' | 'fly';

export interface MultiplayerPlayer {
  id: string;
  name: string;
  lat: number;
  lon: number;
  bearing: number;
  speedMph: number;
  /** `drive` or `fly`, from the room: a flier is drawn as a plane, not a car. */
  mode: MultiplayerMode;
  /** Metres above the street; always 0 for a car. */
  altitude: number;
  /**
   * Nose attitude in degrees, positive climbing; 0 for a car and for level
   * flight. The room trims it from Up/Down and sends it with the pose, so the
   * plane a page draws is angled the way the room says it is flying.
   */
  pitch?: number;
  /**
   * Bank in degrees, positive right, as the ROOM holds it.
   *
   * The room owns the turn, so it owns the roll: publishing it is what lets one
   * page draw another flier banked instead of every plane but your own turning
   * flat.
   */
  roll?: number;
  health: number;
  score: number;
  lap: number;
  checkpoint: number;
  connected: boolean;
}

export interface MultiplayerInput {
  throttle: boolean;
  brake: boolean;
  steering: number;
  fire: boolean;
  /** Climb and descend: Up/Down while flying, unused by a car. */
  rise: boolean;
  lower: boolean;
}

/**
 * One paintball in flight, as the room simulated it.
 *
 * Drawn, never simulated: the room owns the cars and the score, so a ball a page
 * integrated itself would be a second answer to "did that hit?" (AGENTS.md has
 * the reasoning, and why no physics engine is in the bundle for this).
 */
export interface MultiplayerShot {
  id: number;
  shooter: string;
  lat: number;
  lon: number;
  /** Metres above the street: the arc is what makes a lob a lob. */
  altitude: number;
}

/** Where a ball broke on a car, for the room's 2.5 s it is worth remembering. */
export interface MultiplayerSplat {
  id: number;
  shooter: string;
  victim: string;
  lat: number;
  lon: number;
  ageMs: number;
}

export type MultiplayerStatus = 'off' | 'connecting' | 'online' | 'reconnecting' | 'error';

/**
 * One player as the room's plain HTTP `/status` answer names them.
 *
 * This is the LOBBY's read, not a snapshot: a person deciding whether to join
 * wants to see who is in the air before they pick a mode, and that is a fact
 * about the room rather than about their own connection. It carries only what
 * the line says — a name, the mode and a flier's height — because a preview
 * that repeated every field would be a second snapshot with no owner.
 */
export interface RoomPreviewPlayer {
  name: string;
  mode: MultiplayerMode;
  altitude: number;
}

export interface RoomPreview {
  players: RoomPreviewPlayer[];
  /** How many points the room's shared route has, or 0 before anyone joined. */
  route: number;
}

interface Snapshot {
  kind: 'snapshot';
  tick: number;
  /**
   * Absent means "the route has not changed" — a room sends it in the `hello`
   * and again only if the shared street is ever replaced, because 400 points of
   * road in every 50 ms snapshot is most of the bandwidth. An older room that
   * repeats it every tick still reads the same here.
   */
  route?: MultiplayerPoint[];
  players: MultiplayerPlayer[];
  shots?: MultiplayerShot[];
  splats?: MultiplayerSplat[];
}

interface Hello {
  kind: 'hello';
  playerId: string;
  resumeToken: string | null;
  world: Snapshot;
}

@Injectable({ providedIn: 'root' })
export class MultiplayerService {
  private readonly bridge = inject(NativeBridgeService);

  readonly status = signal<MultiplayerStatus>('off');
  readonly error = signal<string | null>(null);
  readonly playerId = signal<string | null>(null);
  readonly players = signal<MultiplayerPlayer[]>([]);
  readonly route = signal<MultiplayerPoint[]>([]);
  readonly shots = signal<MultiplayerShot[]>([]);
  readonly splats = signal<MultiplayerSplat[]>([]);
  readonly snapshotTick = signal(0);
  readonly self = computed(
    () => this.players().find((player) => player.id === this.playerId()) ?? null,
  );
  /**
   * The mode THIS page is playing, as the room reports it.
   *
   * The room's answer is authoritative — it is where the physics live — and a
   * page that has not been told yet (a join in flight, or a shell built before
   * modes existed) reads as a car. A resumed connection keeps the mode it
   * joined with, so a reload does not drop a plane onto the road.
   */
  readonly selfMode = computed<MultiplayerMode>(() => this.self()?.mode ?? 'drive');
  readonly online = computed(() => this.status() === 'online');

  private socket: WebSocket | null = null;
  private endpoint: string | null = null;
  private name = 'Driver';
  private joinRoute: MultiplayerPoint[] = [];
  private mode: MultiplayerMode = 'drive';
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sendTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * A room address the PAGE knows about, which the shell cannot.
   *
   * The desktop app resolves the room its own shell started; a public host
   * names one in its own page configuration. `null` (the shell case) leaves
   * the resolution below exactly as it was.
   */
  overrideEndpoint: string | null = null;
  /**
   * Whether a page with no shell answer may guess a room at its own origin.
   *
   * True is the app's own case: the shell starts the room, and a LAN tab on the
   * gateway reaches it at `<host>:8782`. A page on a static host has nothing
   * listening there, and the guess cost a refused connection on every visit, so
   * `DriveBackend.roomAtOrigin` switches it off.
   */
  roomAtOrigin = true;
  private input: MultiplayerInput = {
    throttle: false,
    brake: false,
    steering: 0,
    fire: false,
    rise: false,
    lower: false,
  };
  private sequence = 0;
  private reconnectDelayMs = 350;
  private requested = false;

  async join(
    name: string,
    route: MultiplayerPoint[],
    mode: MultiplayerMode = 'drive',
  ): Promise<void> {
    this.requested = true;
    this.name = cleanDisplayName(name);
    this.joinRoute = validRoute(route);
    this.mode = mode === 'fly' ? 'fly' : 'drive';
    this.endpoint = await this.resolveEndpoint();
    if (!this.endpoint) {
      this.status.set('error');
      this.error.set(
        this.roomAtOrigin
          ? 'This box did not start its LAN multiplayer room.'
          : 'This page has no multiplayer room — its host did not configure one.',
      );
      return;
    }
    this.open();
  }

  setInput(input: MultiplayerInput): void {
    this.input = {
      throttle: Boolean(input.throttle),
      brake: Boolean(input.brake),
      steering: Number.isFinite(input.steering)
        ? Math.max(-1, Math.min(1, input.steering))
        : 0,
      fire: Boolean(input.fire),
      rise: Boolean(input.rise),
      lower: Boolean(input.lower),
    };
  }

  leave(): void {
    this.requested = false;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ kind: 'leave' }));
    }
    this.disposeSocket();
    this.status.set('off');
    this.error.set(null);
    this.playerId.set(null);
    this.players.set([]);
    this.route.set([]);
    this.shots.set([]);
    this.splats.set([]);
    this.snapshotTick.set(0);
    this.sequence = 0;
  }

  /**
   * Who is in the room now, without joining it.
   *
   * The room answers `GET /status` on the SAME port as the websocket, so the
   * address is the one `resolveEndpoint` already worked out (the shell's answer
   * first, this page's origin second) with the scheme swapped. Nothing is cached
   * and nothing is held: a lobby asks on a timer, and `null` is "could not
   * read" — a sentence the page simply does not draw, never an empty room it
   * invented.
   */
  async roomPreview(): Promise<RoomPreview | null> {
    const endpoint = this.endpoint ?? (await this.resolveEndpoint());
    if (!endpoint) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROOM_PREVIEW_TIMEOUT_MS);
    try {
      const response = await fetch(`${endpoint.replace(/^ws/, 'http')}/status`, {
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      return parseRoomPreview(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private open(): void {
    if (!this.requested || !this.endpoint) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.status.set(this.reconnectDelayMs > 350 ? 'reconnecting' : 'connecting');
    this.error.set(null);
    try {
      const socket = new WebSocket(this.endpoint);
      this.socket = socket;
      socket.addEventListener('open', () => {
        if (this.socket !== socket) {
          return;
        }
        const resumeToken = localStorage.getItem('thedorey.multiplayer.token');
        socket.send(
          JSON.stringify({
            kind: 'join',
            name: this.name,
            resumeToken,
            route: this.joinRoute,
            mode: this.mode,
          }),
        );
        this.reconnectDelayMs = 350;
        this.startInputLoop();
      });
      socket.addEventListener('message', (event) => this.readMessage(event.data));
      socket.addEventListener('close', () => this.onClose(socket));
      socket.addEventListener('error', () => {
        if (this.socket === socket) {
          this.status.set('error');
          this.error.set('The room did not answer. It keeps retrying.');
        }
      });
    } catch {
      this.onClose(null);
    }
  }

  private readMessage(data: unknown): void {
    if (typeof data !== 'string') {
      return;
    }
    let message: Hello | Snapshot;
    try {
      message = JSON.parse(data) as Hello | Snapshot;
    } catch {
      return;
    }
    if (message.kind === 'hello') {
      this.playerId.set(message.playerId);
      if (message.resumeToken) {
        localStorage.setItem('thedorey.multiplayer.token', message.resumeToken);
      }
      this.applySnapshot(message.world);
      this.status.set('online');
      this.error.set(null);
      return;
    }
    if (message.kind === 'snapshot') {
      this.applySnapshot(message);
    }
  }

  private applySnapshot(snapshot: Snapshot): void {
    this.players.set(
      snapshot.players.filter(validPlayer).map((player) => ({
        ...player,
        mode: playerMode(player.mode),
        altitude: Number.isFinite(player.altitude) ? player.altitude : 0,
      })),
    );
    if (Array.isArray(snapshot.route)) {
      this.route.set(validRoute(snapshot.route));
    }
    this.shots.set(validShots(snapshot.shots));
    this.splats.set(validSplats(snapshot.splats));
    this.snapshotTick.set(snapshot.tick);
  }

  private startInputLoop(): void {
    if (this.sendTimer) {
      clearInterval(this.sendTimer);
    }
    this.sendTimer = setInterval(() => {
      if (this.socket?.readyState !== WebSocket.OPEN) {
        return;
      }
      this.sequence += 1;
      this.socket.send(
        JSON.stringify({
          kind: 'input',
          ...this.input,
          seq: this.sequence,
        }),
      );
    }, 33);
  }

  private onClose(socket: WebSocket | null): void {
    if (socket && this.socket !== socket) {
      return;
    }
    this.disposeSocket();
    if (!this.requested) {
      return;
    }
    this.status.set('reconnecting');
    this.error.set('Connection lost — rejoining the room automatically.');
    this.reconnectDelayMs = Math.min(5_000, this.reconnectDelayMs * 1.6);
    this.reconnectTimer = setTimeout(() => this.open(), this.reconnectDelayMs);
  }

  private disposeSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sendTimer) {
      clearInterval(this.sendTimer);
      this.sendTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (
      socket &&
      socket.readyState !== WebSocket.CLOSING &&
      socket.readyState !== WebSocket.CLOSED
    ) {
      socket.close();
    }
  }

  /**
   * The room's address: the SHELL's answer first, the page's own origin second.
   *
   * The shell is what starts the room, so only it knows the address it binds.
   * Reading `location.hostname` first sent a packaged Windows build to
   * `ws://tauri.localhost:8782` — a virtual host only the app answers, which
   * resolves nowhere on the network — so Join sat on "The room did not answer"
   * and fire stayed disabled for ever (bench 2026-12-04, while the same press
   * worked in a browser tab on 127.0.0.1). A loopback or virtual host becomes
   * 127.0.0.1, the interface the room itself listens on.
   */
  private async resolveEndpoint(): Promise<string | null> {
    if (this.overrideEndpoint) {
      return this.overrideEndpoint;
    }
    const fromShell = await this.bridge.multiplayerEndpoint();
    if (fromShell) {
      return fromShell;
    }
    if (!this.roomAtOrigin) {
      return null;
    }
    if (typeof location === 'undefined' || !/^http:/.test(location.protocol)) {
      return null;
    }
    const host = location.hostname;
    const local = !host || LOCAL_ROOM_HOSTS.has(host);
    return `ws://${local ? '127.0.0.1' : host}:${ROOM_PORT}`;
  }
}

export function cleanDisplayName(value: string): string {
  const clean = value.trim().replace(/\s+/g, ' ').slice(0, 18);
  return clean || 'Driver';
}

export function validRoute(route: MultiplayerPoint[]): MultiplayerPoint[] {
  return route
    .filter(
      (point) =>
        Number.isFinite(point?.lat) &&
        Number.isFinite(point?.lon) &&
        Math.abs(point.lat) <= 85 &&
        Math.abs(point.lon) <= 180,
    )
    .slice(0, 400);
}

export function validShots(shots: MultiplayerShot[] | undefined): MultiplayerShot[] {
  return (shots ?? [])
    .filter(
      (shot) =>
        !!shot &&
        typeof shot.shooter === 'string' &&
        Number.isFinite(shot.id) &&
        Number.isFinite(shot.lat) &&
        Number.isFinite(shot.lon) &&
        Number.isFinite(shot.altitude) &&
        Math.abs(shot.lat) <= 85 &&
        Math.abs(shot.lon) <= 180,
    )
    .slice(0, 64);
}

export function validSplats(splats: MultiplayerSplat[] | undefined): MultiplayerSplat[] {
  return (splats ?? [])
    .filter(
      (splat) =>
        !!splat &&
        typeof splat.shooter === 'string' &&
        typeof splat.victim === 'string' &&
        Number.isFinite(splat.id) &&
        Number.isFinite(splat.lat) &&
        Number.isFinite(splat.lon) &&
        Math.abs(splat.lat) <= 85 &&
        Math.abs(splat.lon) <= 180,
    )
    .slice(0, 32);
}

/**
 * The mode a room row reports.
 *
 * A shell built before the choice existed sends no `mode` at all, and a value
 * nobody wrote is a car: the default must put a page on the road rather than in
 * the air.
 */
export function playerMode(raw: unknown): MultiplayerMode {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'fly' ? 'fly' : 'drive';
}

/**
 * A room's `/status` body, read defensively.
 *
 * A room that is not running, an older build with no route, a proxy error page:
 * all of them are `null` rather than a lobby that claims an empty room. A
 * player with no name is dropped — there is nothing to show — while an unreadable
 * altitude is the ground, which is what a car reports anyway.
 */
export function parseRoomPreview(raw: unknown): RoomPreview | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const row = raw as { players?: unknown; route?: unknown };
  if (!Array.isArray(row.players)) {
    return null;
  }
  const players: RoomPreviewPlayer[] = [];
  for (const entry of row.players) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const player = entry as { name?: unknown; mode?: unknown; altitude?: unknown };
    if (typeof player.name !== 'string' || !player.name.trim()) {
      continue;
    }
    players.push({
      name: cleanDisplayName(player.name),
      mode: playerMode(player.mode),
      altitude:
        typeof player.altitude === 'number' && Number.isFinite(player.altitude)
          ? Math.max(0, player.altitude)
          : 0,
    });
  }
  return {
    players,
    route: typeof row.route === 'number' && Number.isFinite(row.route) ? row.route : 0,
  };
}

/**
 * The lobby's one line: who is in the room, and which of them are flying.
 *
 * A flier's height is named because it is the fact that decides a join as a
 * car: a plane at 70 m can be seen and a plane at 290 m is out of a marker's
 * reach, and the room's own label says the same thing once a person is in. An
 * empty string means "nothing to say" (the read failed), which is deliberately
 * different from an empty room.
 */
export function roomPreviewLine(preview: RoomPreview | null): string {
  if (!preview) {
    return '';
  }
  if (!preview.players.length) {
    // A room keeps its street after the last player leaves; that room is still
    // joinable, and saying "you would be the first in" over a working Join
    // button would be a lie about the street.
    return preview.route >= 2
      ? 'The room is empty, but its street is already built — joining drives it.'
      : 'The room is empty — you would be the first in.';
  }
  const drivers = preview.players
    .filter((player) => player.mode === 'drive')
    .map((player) => player.name);
  const fliers = preview.players
    .filter((player) => player.mode === 'fly')
    .map((player) => `${player.name} at ${Math.round(player.altitude)} m`);
  const parts: string[] = [];
  if (drivers.length) {
    parts.push(`🚗 ${drivers.join(', ')}`);
  }
  if (fliers.length) {
    parts.push(`✈ ${fliers.join(', ')}`);
  }
  return `In the room now: ${parts.join(' · ')}`;
}

function validPlayer(player: MultiplayerPlayer): boolean {
  return (
    !!player &&
    typeof player.id === 'string' &&
    Number.isFinite(player.lat) &&
    Number.isFinite(player.lon) &&
    Number.isFinite(player.speedMph)
  );
}
