/**
 * The room's foe, drawn: the monster of the city whose street the room is
 * racing on.
 *
 * The room decides everything that matters (`host/room.mjs`): which city raises
 * which monster, where it patrols, when it spits, how much paint it has left.
 * This module is the drawing half, kept out of the component for the reason
 * `paintball-model` is — a mesh and a matrix are data a test can check, while
 * the component owns the GL program, the buffers and the clock.
 *
 * Three faces, one fight. Phoenix raises its fire bird, Tokyo raises Godzilla
 * and New York raises King Kong, and the room reports which as the row's id, so
 * a page that knows the id draws the city's monster and a page that does not
 * still draws a flier over the street.
 *
 * They are built here and not borrowed from the aeroplane mesh on purpose: the
 * room has to describe the foe to a page that has never heard of it (one extra
 * `fly` row), but a page that DOES know about it should not draw a Cessna. A
 * bird has wings that beat from the shoulder; a kaiju and a giant ape stand on
 * the road, so their models are built with their feet at z = 0 and their meshes
 * are sized by HEIGHT rather than by wingspan.
 *
 * Units are the model's own size in metres (the wingspan for the bird, the
 * height for the walkers), nose at -y, exactly like the aeroplane in
 * `world-view/aircraft-model`.
 */
import type { AircraftMesh, Mat4 } from '../world-view/aircraft-model';
import {
  aircraftModelMatrix,
  beveledAircraftMesh,
  mat4Multiply,
  mat4RotationY,
} from '../world-view/aircraft-model';

/** The monsters a room can raise. */
export type BossKind = 'phoenix' | 'godzilla' | 'kong';

const BOSS_KINDS: readonly BossKind[] = ['phoenix', 'godzilla', 'kong'];

/**
 * Which monster a `players` row is, or null when it is a person.
 *
 * The wire's one marker: a row whose id is one of these is the foe, not a
 * driver. The room gives its monster the city's own id (`phoenix`, `godzilla`,
 * `kong`), so the id is the whole contract — no extra field for an old page to
 * fail to read, and a page that does not know the id still draws it as a flier.
 */
export function bossKindOf(id: string | null | undefined): BossKind | null {
  return BOSS_KINDS.includes(id as BossKind) ? (id as BossKind) : null;
}

export function isBossId(id: string | null | undefined): id is BossKind {
  return bossKindOf(id) !== null;
}

type Rgb = [number, number, number];

interface BossProfile {
  name: string;
  /** The boss bar's emblem. */
  mark: string;
  /** What the model is drawn at, in metres: wingspan for the bird, height for a walker. */
  sizeMetres: number;
  body: Rgb;
  limb: Rgb;
}

const PROFILES: Record<BossKind, BossProfile> = {
  phoenix: { name: 'Phoenix', mark: '🔥', sizeMetres: 24, body: [232, 88, 16], limb: [251, 146, 24] },
  godzilla: { name: 'Godzilla', mark: '🦖', sizeMetres: 30, body: [64, 92, 66], limb: [82, 110, 76] },
  kong: { name: 'King Kong', mark: '🦍', sizeMetres: 26, body: [96, 66, 44], limb: [116, 82, 54] },
};

export function bossName(kind: BossKind): string {
  return PROFILES[kind].name;
}

export function bossMark(kind: BossKind): string {
  return PROFILES[kind].mark;
}

/**
 * How the monster is said out loud, where a name would read as something else:
 * "Phoenix is 30 metres away" sounds like the city, "the phoenix" does not.
 */
export function bossSpokenName(kind: BossKind): string {
  return kind === 'phoenix' ? 'the phoenix' : PROFILES[kind].name;
}

export function bossSizeMetres(kind: BossKind): number {
  return PROFILES[kind].sizeMetres;
}

function scaled(rgb: Rgb): Rgb {
  return rgb.map((channel) => channel / 255) as Rgb;
}

/** Ember for the body, flame for the wings: two tones, because one is a blob. */
export function bossBodyColor(kind: BossKind): Rgb {
  return scaled(PROFILES[kind].body);
}

export function bossLimbColor(kind: BossKind): Rgb {
  return scaled(PROFILES[kind].limb);
}

interface BoxPart {
  center: readonly [number, number, number];
  size: readonly [number, number, number];
}

/** Body, neck, head, beak and a tail fan. Everything but the wings. */
const PHOENIX_BODY: readonly BoxPart[] = [
  // The trunk, long along the flight axis.
  { center: [0, 0.04, 0], size: [0.16, 0.46, 0.14] },
  // Neck, reaching forward and up out of the chest.
  { center: [0, -0.2, 0.09], size: [0.09, 0.16, 0.09] },
  // Head.
  { center: [0, -0.32, 0.15], size: [0.1, 0.12, 0.1] },
  // Beak.
  { center: [0, -0.41, 0.13], size: [0.04, 0.09, 0.04] },
  // Tail fan.
  { center: [0, 0.36, 0.05], size: [0.22, 0.36, 0.03] },
  // One plume standing out of the fan, which is what reads as fire at distance.
  { center: [0, 0.52, 0.1], size: [0.06, 0.2, 0.02] },
];

/**
 * One wing, on the +x side, in two panels.
 *
 * Its pivot is the model's own origin — the shoulder — because a wing that
 * rotated about its own middle would saw through the body as it flapped.
 *
 * The tip is at exactly 0.5, so the two wings are 1.0 across and `sizeMetres`
 * is the wingspan rather than something a caller has to correct: the first
 * version reached 0.6 and drew a 24 m bird 28.8 m wide, which is a silhouette
 * that promises hits the room's 12 m body refuses.
 */
const PHOENIX_LIMBS: readonly BoxPart[] = [
  { center: [0.19, 0, 0.02], size: [0.38, 0.26, 0.03] },
  { center: [0.44, -0.04, 0.02], size: [0.12, 0.18, 0.02] },
];

/**
 * Godzilla, standing on the road: feet at z = 0, head near z = 1.
 *
 * The legs are part of the body mesh — a walking kaiju does not need two more
 * GL draws to read as walking — while the arms are the limb mesh, so they can
 * swing about the shoulders.
 */
const GODZILLA_BODY: readonly BoxPart[] = [
  // Feet and shins, planted either side of the midline.
  { center: [-0.13, 0.02, 0.12], size: [0.15, 0.22, 0.24] },
  { center: [0.13, 0.02, 0.12], size: [0.15, 0.22, 0.24] },
  // Thighs.
  { center: [-0.13, 0.01, 0.32], size: [0.17, 0.24, 0.2] },
  { center: [0.13, 0.01, 0.32], size: [0.17, 0.24, 0.2] },
  // Hips and belly.
  { center: [0, 0.01, 0.5], size: [0.34, 0.3, 0.24] },
  // Chest, broader than the belly.
  { center: [0, -0.02, 0.68], size: [0.4, 0.28, 0.24] },
  // Neck.
  { center: [0, -0.05, 0.82], size: [0.2, 0.2, 0.14] },
  // Head.
  { center: [0, -0.09, 0.9], size: [0.22, 0.3, 0.14] },
  // Snout and jaw.
  { center: [0, -0.26, 0.87], size: [0.16, 0.16, 0.08] },
  // Tail, out behind and down.
  { center: [0, 0.24, 0.42], size: [0.14, 0.42, 0.12] },
  // Dorsal plates, standing out of the spine.
  { center: [0, 0.02, 0.8], size: [0.05, 0.1, 0.12] },
  { center: [0, 0.12, 0.62], size: [0.05, 0.1, 0.1] },
  { center: [0, 0.22, 0.5], size: [0.04, 0.08, 0.08] },
];

/** One short, forward-reaching arm on the +x side. */
const GODZILLA_LIMBS: readonly BoxPart[] = [
  { center: [0.26, -0.1, 0.6], size: [0.14, 0.24, 0.1] },
];

/**
 * King Kong: a barrel chest, a brow, and arms long enough to reach the road.
 *
 * The legs are in the body mesh and the arms are the limb mesh, for the same
 * reason Godzilla's are: the arms swing, the stance does not.
 */
const KONG_BODY: readonly BoxPart[] = [
  // Feet.
  { center: [-0.12, 0.02, 0.07], size: [0.16, 0.26, 0.14] },
  { center: [0.12, 0.02, 0.07], size: [0.16, 0.26, 0.14] },
  // Shins.
  { center: [-0.12, 0.02, 0.22], size: [0.15, 0.2, 0.2] },
  { center: [0.12, 0.02, 0.22], size: [0.15, 0.2, 0.2] },
  // Torso.
  { center: [0, 0, 0.52], size: [0.46, 0.32, 0.4] },
  // Chest, set a little forward of the belly.
  { center: [0, -0.02, 0.7], size: [0.44, 0.3, 0.16] },
  // Head.
  { center: [0, -0.05, 0.84], size: [0.22, 0.24, 0.18] },
  // Brow.
  { center: [0, -0.15, 0.87], size: [0.24, 0.08, 0.06] },
  // Jaw.
  { center: [0, -0.15, 0.78], size: [0.14, 0.12, 0.06] },
];

/** A long arm and a fist, on the +x side, reaching almost to the road. */
const KONG_LIMBS: readonly BoxPart[] = [
  { center: [0.3, -0.04, 0.42], size: [0.14, 0.22, 0.44] },
  { center: [0.3, -0.08, 0.17], size: [0.17, 0.22, 0.16] },
];

const BODIES: Record<BossKind, readonly BoxPart[]> = {
  phoenix: PHOENIX_BODY,
  godzilla: GODZILLA_BODY,
  kong: KONG_BODY,
};

const LIMBS: Record<BossKind, readonly BoxPart[]> = {
  phoenix: PHOENIX_LIMBS,
  godzilla: GODZILLA_LIMBS,
  kong: KONG_LIMBS,
};

export function bossMesh(kind: BossKind): AircraftMesh {
  // Beveled at 1.2% of its own height: 36 cm on a 30 m kaiju, which is a
  // chamfer the eye reads at a hundred pixels and a rounding nobody resolves
  // at a thousand. The outer size is unchanged, so the room's hit box still
  // describes the silhouette on screen.
  return beveledAircraftMesh(BODIES[kind], 0.012);
}

/**
 * The pair of limbs for one side.
 *
 * The box builder is axis-aligned, so a side is the same boxes with their x
 * centres negated: no mirroring of winding or normals, which a rotation or a
 * negative scale would have cost.
 */
export function bossLimbMesh(kind: BossKind, side: 1 | -1 = 1): AircraftMesh {
  return beveledAircraftMesh(
    LIMBS[kind].map((part) => ({
      center: [side * part.center[0], part.center[1], part.center[2]] as const,
      size: part.size,
    })),
  );
}

export interface BossPose {
  lat: number;
  lon: number;
  /** Metres above the STREET; the caller adds the ground under it. */
  altitudeMetres: number;
  /** Degrees clockwise from north. */
  headingDeg: number;
}

function baseMatrix(kind: BossKind, pose: BossPose): Mat4 {
  return aircraftModelMatrix({
    lat: pose.lat,
    lon: pose.lon,
    altitudeMetres: Math.max(0, pose.altitudeMetres),
    headingDeg: pose.headingDeg,
    spanMetres: bossSizeMetres(kind),
  });
}

/**
 * The body's placement, tilted a little with the stroke.
 *
 * A giant bird that holds perfectly level while its wings beat is a kite on a
 * wire; the small roll about its own forward axis is what makes the whole shape
 * answer the wings. The walkers lean far less, because a kaiju rolling like a
 * gull would read as falling over.
 */
export function bossBodyMatrix(kind: BossKind, pose: BossPose, swingDeg = 0): Mat4 {
  const lean = kind === 'phoenix' ? 0.12 : 0.03;
  return mat4Multiply(baseMatrix(kind, pose), mat4RotationY((swingDeg * lean * Math.PI) / 180));
}

/**
 * One limb's placement.
 *
 * The mesh extends along ±x from the shoulder, so a rotation about the model's
 * forward (y) axis lifts the tip. The two sides take OPPOSITE rotations for
 * both tips to rise together, which is why the sign is the side's and not the
 * swing's.
 */
export function bossLimbMatrix(
  kind: BossKind,
  pose: BossPose,
  side: 1 | -1,
  swingDeg: number,
): Mat4 {
  return mat4Multiply(baseMatrix(kind, pose), mat4RotationY((-side * swingDeg * Math.PI) / 180));
}

/**
 * The beat, in degrees, from a clock in milliseconds.
 *
 * The bird's 5.2 rad/s is about one beat every 1.2 s with a 30° swing: slow
 * enough to read as a heavy bird rather than a sparrow. Kong's arms swing at
 * half that pace and Godzilla's barely move, which is the difference between a
 * thing that flies and a thing that walks.
 */
export function bossSwingDegrees(kind: BossKind, elapsedMs: number): number {
  const seconds = Number.isFinite(elapsedMs) ? elapsedMs / 1000 : 0;
  if (kind === 'godzilla') {
    return 8 * Math.sin(seconds * 2.2);
  }
  if (kind === 'kong') {
    return 18 * Math.sin(seconds * 4.2);
  }
  return 30 * Math.sin(seconds * 5.2);
}
