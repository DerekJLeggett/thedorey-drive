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
 *
 * The shapes are LOFTS rather than boxes, and that is the difference between a
 * monster and a stack of crates. An animal is round: its torso swells at the
 * chest and tapers at the hips, its tail is a cone that droops, its neck is a
 * tube that bends forward, and its plates stand off a spine. A chamfered box can
 * do none of those without a visible step at every joint, so the body is a ring
 * per change of width, the way the car's saloon is a real mesh rather than five
 * crates with wheels. Each part also carries a palette entry — hide, belly,
 * plates, horn, eye — because one `uColor` can only ever make a monster one
 * colour, and a kaiju that is a single flat green is a toy.
 */
import type { AircraftMesh, Mat4, MeshShape, Rgb255 } from '../world-view/aircraft-model';
import {
  aircraftModelMatrix,
  detailedMesh,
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

/**
 * The palette a monster's mesh carries, per part.
 *
 * The body and limb BULK stay the profile's colours (they are the boss bar's
 * emblem too, so a driver reads one animal in two places), while the belly,
 * plates, claws, beak and eye are their own entries — that is the whole reason
 * the mesh has a palette instead of a uniform.
 */
const HIDE: Record<BossKind, Rgb255> = {
  phoenix: [232, 88, 16],
  godzilla: [64, 92, 66],
  kong: [96, 66, 44],
};

const LIMB: Record<BossKind, Rgb255> = {
  phoenix: [251, 146, 24],
  godzilla: [82, 110, 76],
  kong: [116, 82, 54],
};

const BELLY: Record<BossKind, Rgb255> = {
  phoenix: [252, 186, 74],
  godzilla: [124, 138, 96],
  kong: [150, 112, 82],
};

const PLATE: Record<BossKind, Rgb255> = {
  phoenix: [252, 196, 96],
  godzilla: [206, 196, 164],
  kong: [72, 50, 34],
};

const BEAK: Rgb255 = [236, 190, 60];
const CLAW: Rgb255 = [214, 208, 188];
const EYE: Rgb255 = [232, 196, 72];

/**
 * Godzilla, standing on the road: feet at z = 0, the top of the head at 0.98.
 *
 * Legs, torso, neck, head, jaw, tail and dorsal plates. The belly is a loft of
 * its own, pushed just proud of the torso, because a reptile's underside is a
 * lighter slab and a palette entry cannot paint half a tube.
 */
const GODZILLA_BODY: readonly MeshShape[] = [
  // Feet, one written and one mirrored, flat on the road.
  {
    shape: 'loft',
    axis: 'y',
    segments: 9,
    rgb: HIDE.godzilla,
    rings: [
      { z: -0.17, rx: 0.03, ry: 0.06, cx: 0.035, cy: -0.13 },
      { z: -0.05, rx: 0.038, ry: 0.072, cx: 0.04, cy: -0.13 },
      { z: 0.07, rx: 0.03, ry: 0.058, cx: 0.04, cy: -0.13 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 9,
    rgb: HIDE.godzilla,
    mirrorX: true,
    rings: [
      { z: -0.17, rx: 0.03, ry: 0.06, cx: 0.035, cy: 0.13 },
      { z: -0.05, rx: 0.038, ry: 0.072, cx: 0.04, cy: 0.13 },
      { z: 0.07, rx: 0.03, ry: 0.058, cx: 0.04, cy: 0.13 },
    ],
  },
  // The legs: thick at the thigh, narrowing to the ankle.
  {
    shape: 'loft',
    segments: 11,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.0, rx: 0.095, ry: 0.112, cx: -0.13 },
      { z: 0.12, rx: 0.078, ry: 0.094, cx: -0.13 },
      { z: 0.25, rx: 0.07, ry: 0.084, cx: -0.13 },
      { z: 0.37, rx: 0.092, ry: 0.102, cx: -0.135 },
    ],
  },
  {
    shape: 'loft',
    segments: 11,
    rgb: HIDE.godzilla,
    mirrorX: true,
    rings: [
      { z: 0.0, rx: 0.095, ry: 0.112, cx: 0.13 },
      { z: 0.12, rx: 0.078, ry: 0.094, cx: 0.13 },
      { z: 0.25, rx: 0.07, ry: 0.084, cx: 0.13 },
      { z: 0.37, rx: 0.092, ry: 0.102, cx: 0.135 },
    ],
  },
  // The torso, widest at the ribs and heaviest at the chest.
  {
    shape: 'loft',
    segments: 14,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.28, rx: 0.16, ry: 0.13 },
      { z: 0.42, rx: 0.2, ry: 0.155 },
      { z: 0.56, rx: 0.21, ry: 0.152 },
      { z: 0.68, rx: 0.19, ry: 0.135 },
      { z: 0.78, rx: 0.145, ry: 0.11 },
    ],
  },
  // The belly slab, proud of the chest.
  {
    shape: 'loft',
    segments: 12,
    rgb: BELLY.godzilla,
    rings: [
      { z: 0.32, rx: 0.09, ry: 0.045, cy: -0.1 },
      { z: 0.46, rx: 0.115, ry: 0.05, cy: -0.11 },
      { z: 0.6, rx: 0.11, ry: 0.048, cy: -0.105 },
      { z: 0.7, rx: 0.08, ry: 0.04, cy: -0.09 },
    ],
  },
  // The neck, leaning forward so the head is over the road, not the hips.
  {
    shape: 'loft',
    segments: 12,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.74, rx: 0.1, ry: 0.088, cy: -0.02 },
      { z: 0.84, rx: 0.085, ry: 0.08, cy: -0.045 },
      { z: 0.9, rx: 0.075, ry: 0.072, cy: -0.065 },
    ],
  },
  // The head, lofted front to back.
  {
    shape: 'loft',
    axis: 'y',
    segments: 12,
    rgb: HIDE.godzilla,
    rings: [
      { z: -0.24, rx: 0.04, ry: 0.05, cx: 0.875 },
      { z: -0.16, rx: 0.065, ry: 0.082, cx: 0.905 },
      { z: -0.02, rx: 0.07, ry: 0.088, cx: 0.905 },
      { z: 0.08, rx: 0.055, ry: 0.065, cx: 0.885 },
    ],
  },
  // The jaw, set low and forward of the head.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: BELLY.godzilla,
    rings: [
      { z: -0.3, rx: 0.026, ry: 0.05, cx: 0.868 },
      { z: -0.18, rx: 0.042, ry: 0.068, cx: 0.872 },
    ],
  },
  // The tail: five rings from the hips to a point, drooping as it goes.
  {
    shape: 'loft',
    axis: 'y',
    segments: 11,
    rgb: HIDE.godzilla,
    rings: [
      { z: 0.06, rx: 0.1, ry: 0.1, cx: 0.42 },
      { z: 0.2, rx: 0.078, ry: 0.07, cx: 0.33 },
      { z: 0.32, rx: 0.05, ry: 0.045, cx: 0.25 },
      { z: 0.46, rx: 0.02, ry: 0.018, cx: 0.17 },
    ],
  },
  // Dorsal plates, standing out of the spine all the way down the back.
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.66, rx: 0.022, ry: 0.055, cy: 0.12 },
      { z: 0.74, rx: 0.014, ry: 0.04, cy: 0.133 },
      { z: 0.79, rx: 0.004, ry: 0.008, cy: 0.14 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.54, rx: 0.022, ry: 0.06, cy: 0.138 },
      { z: 0.62, rx: 0.014, ry: 0.042, cy: 0.148 },
      { z: 0.67, rx: 0.004, ry: 0.008, cy: 0.155 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.42, rx: 0.02, ry: 0.055, cy: 0.14 },
      { z: 0.49, rx: 0.012, ry: 0.038, cy: 0.15 },
      { z: 0.54, rx: 0.004, ry: 0.008, cy: 0.155 },
    ],
  },
  {
    shape: 'loft',
    segments: 8,
    rgb: PLATE.godzilla,
    rings: [
      { z: 0.32, rx: 0.018, ry: 0.045, cy: 0.12 },
      { z: 0.38, rx: 0.01, ry: 0.03, cy: 0.13 },
      { z: 0.42, rx: 0.004, ry: 0.007, cy: 0.135 },
    ],
  },
  // The eyes, the only pair of parts that has to be exactly placed.
  { shape: 'box', center: [-0.046, -0.205, 0.928], size: [0.03, 0.03, 0.024], rgb: EYE },
  { shape: 'box', center: [0.046, -0.205, 0.928], size: [0.03, 0.03, 0.024], rgb: EYE },
];

/** One short, forward-reaching arm on the +x side, with a claw at the end. */
const GODZILLA_LIMBS: readonly MeshShape[] = [
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: LIMB.godzilla,
    rings: [
      { z: 0.15, rx: 0.062, ry: 0.062, cx: -0.03, cy: 0.63 },
      { z: 0.25, rx: 0.048, ry: 0.048, cx: -0.09, cy: 0.6 },
      { z: 0.31, rx: 0.036, ry: 0.036, cx: -0.13, cy: 0.575 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 8,
    rgb: CLAW,
    rings: [
      { z: 0.3, rx: 0.03, ry: 0.03, cx: -0.15, cy: 0.56 },
      { z: 0.35, rx: 0.012, ry: 0.012, cx: -0.17, cy: 0.55 },
    ],
  },
];

/**
 * King Kong: a barrel chest, a brow, and arms long enough to reach the road.
 *
 * The arms are the limb mesh and they hang: the shoulder is at the model's own
 * origin, so the mesh runs out along +x while dropping in z, which is what makes
 * the swing read as an ape shifting its weight rather than a bird's wing beat.
 */
const KONG_BODY: readonly MeshShape[] = [
  // Feet.
  {
    shape: 'loft',
    axis: 'y',
    segments: 9,
    rgb: HIDE.kong,
    rings: [
      { z: -0.15, rx: 0.045, ry: 0.075, cx: 0.035, cy: -0.12 },
      { z: 0.0, rx: 0.055, ry: 0.09, cx: 0.04, cy: -0.12 },
      { z: 0.09, rx: 0.045, ry: 0.07, cx: 0.04, cy: -0.12 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 9,
    rgb: HIDE.kong,
    mirrorX: true,
    rings: [
      { z: -0.15, rx: 0.045, ry: 0.075, cx: 0.035, cy: 0.12 },
      { z: 0.0, rx: 0.055, ry: 0.09, cx: 0.04, cy: 0.12 },
      { z: 0.09, rx: 0.045, ry: 0.07, cx: 0.04, cy: 0.12 },
    ],
  },
  // The legs, short and heavy.
  {
    shape: 'loft',
    segments: 11,
    rgb: HIDE.kong,
    rings: [
      { z: 0.0, rx: 0.1, ry: 0.11, cx: -0.12 },
      { z: 0.12, rx: 0.095, ry: 0.1, cx: -0.12 },
      { z: 0.26, rx: 0.09, ry: 0.1, cx: -0.125 },
      { z: 0.38, rx: 0.115, ry: 0.115, cx: -0.13 },
    ],
  },
  {
    shape: 'loft',
    segments: 11,
    rgb: HIDE.kong,
    mirrorX: true,
    rings: [
      { z: 0.0, rx: 0.1, ry: 0.11, cx: 0.12 },
      { z: 0.12, rx: 0.095, ry: 0.1, cx: 0.12 },
      { z: 0.26, rx: 0.09, ry: 0.1, cx: 0.125 },
      { z: 0.38, rx: 0.115, ry: 0.115, cx: 0.13 },
    ],
  },
  // The torso: shoulders wider than the hips, which is the whole silhouette.
  {
    shape: 'loft',
    segments: 14,
    rgb: HIDE.kong,
    rings: [
      { z: 0.3, rx: 0.19, ry: 0.15 },
      { z: 0.44, rx: 0.235, ry: 0.175 },
      { z: 0.58, rx: 0.26, ry: 0.185 },
      { z: 0.7, rx: 0.23, ry: 0.16 },
      { z: 0.77, rx: 0.17, ry: 0.12 },
    ],
  },
  // The chest, a lighter slab across the front.
  {
    shape: 'loft',
    segments: 12,
    rgb: BELLY.kong,
    rings: [
      { z: 0.4, rx: 0.13, ry: 0.05, cy: -0.14 },
      { z: 0.52, rx: 0.16, ry: 0.055, cy: -0.15 },
      { z: 0.64, rx: 0.15, ry: 0.05, cy: -0.14 },
      { z: 0.72, rx: 0.1, ry: 0.04, cy: -0.12 },
    ],
  },
  // The neck, a short tube set forward of the shoulders.
  {
    shape: 'loft',
    segments: 11,
    rgb: HIDE.kong,
    rings: [
      { z: 0.75, rx: 0.1, ry: 0.09 },
      { z: 0.83, rx: 0.085, ry: 0.08, cy: -0.01 },
    ],
  },
  // The head.
  {
    shape: 'loft',
    axis: 'y',
    segments: 12,
    rgb: HIDE.kong,
    rings: [
      { z: -0.2, rx: 0.05, ry: 0.06, cx: 0.865 },
      { z: -0.12, rx: 0.075, ry: 0.085, cx: 0.9 },
      { z: 0.0, rx: 0.08, ry: 0.09, cx: 0.905 },
      { z: 0.08, rx: 0.06, ry: 0.07, cx: 0.885 },
    ],
  },
  // The brow, the one ridge that makes an ape's face read.
  { shape: 'box', center: [0, -0.17, 0.938], size: [0.17, 0.06, 0.032], rgb: PLATE.kong },
  // The muzzle, in the lighter face tone.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: BELLY.kong,
    rings: [
      { z: -0.28, rx: 0.035, ry: 0.055, cx: 0.875 },
      { z: -0.16, rx: 0.05, ry: 0.07, cx: 0.885 },
    ],
  },
  // The ears, flat against the skull.
  { shape: 'box', center: [-0.115, -0.06, 0.94], size: [0.03, 0.05, 0.06], rgb: PLATE.kong },
  { shape: 'box', center: [0.115, -0.06, 0.94], size: [0.03, 0.05, 0.06], rgb: PLATE.kong },
  // The eyes.
  { shape: 'box', center: [-0.04, -0.212, 0.922], size: [0.028, 0.025, 0.022], rgb: EYE },
  { shape: 'box', center: [0.04, -0.212, 0.922], size: [0.028, 0.025, 0.022], rgb: EYE },
];

/** A long arm and a fist, on the +x side, reaching almost to the road. */
const KONG_LIMBS: readonly MeshShape[] = [
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: LIMB.kong,
    rings: [
      { z: 0.18, rx: 0.075, ry: 0.075, cx: -0.02, cy: 0.69 },
      { z: 0.3, rx: 0.065, ry: 0.065, cx: -0.05, cy: 0.52 },
      { z: 0.4, rx: 0.055, ry: 0.055, cx: -0.06, cy: 0.33 },
      { z: 0.46, rx: 0.05, ry: 0.05, cx: -0.06, cy: 0.22 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: HIDE.kong,
    rings: [
      { z: 0.44, rx: 0.075, ry: 0.075, cx: -0.07, cy: 0.19 },
      { z: 0.52, rx: 0.07, ry: 0.07, cx: -0.07, cy: 0.18 },
    ],
  },
];

/**
 * Phoenix: a lofted body and neck, a beak, a fan of tail feathers and three
 * feather panels per wing.
 *
 * Its wings are the limb mesh, because they beat from the shoulder — the same
 * pivot `bossLimbMatrix` has always used. The tip of the longest panel is at
 * exactly x = 0.5, so `sizeMetres` is the wingspan rather than something a
 * caller has to correct.
 */
const PHOENIX_BODY: readonly MeshShape[] = [
  // The body.
  {
    shape: 'loft',
    axis: 'y',
    segments: 13,
    rgb: HIDE.phoenix,
    rings: [
      { z: -0.26, rx: 0.055, ry: 0.055, cx: 0.06 },
      { z: -0.16, rx: 0.09, ry: 0.095, cx: 0.05 },
      { z: 0.02, rx: 0.095, ry: 0.105, cx: 0.04 },
      { z: 0.18, rx: 0.07, ry: 0.08, cx: 0.03 },
      { z: 0.27, rx: 0.04, ry: 0.045, cx: 0.02 },
    ],
  },
  // The breast, in the lighter tone under the body.
  {
    shape: 'loft',
    axis: 'y',
    segments: 11,
    rgb: BELLY.phoenix,
    rings: [
      { z: -0.2, rx: 0.05, ry: 0.04, cx: 0.0 },
      { z: -0.06, rx: 0.06, ry: 0.045, cx: -0.005 },
      { z: 0.1, rx: 0.045, ry: 0.035, cx: 0.0 },
    ],
  },
  // The neck, rising forward out of the chest.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: HIDE.phoenix,
    rings: [
      { z: -0.34, rx: 0.04, ry: 0.04, cx: 0.15 },
      { z: -0.24, rx: 0.05, ry: 0.05, cx: 0.1 },
    ],
  },
  // The head.
  {
    shape: 'loft',
    axis: 'y',
    segments: 10,
    rgb: HIDE.phoenix,
    rings: [
      { z: -0.44, rx: 0.045, ry: 0.045, cx: 0.17 },
      { z: -0.34, rx: 0.055, ry: 0.055, cx: 0.17 },
    ],
  },
  // The beak.
  {
    shape: 'loft',
    axis: 'y',
    segments: 8,
    rgb: BEAK,
    rings: [
      { z: -0.54, rx: 0.014, ry: 0.014, cx: 0.155 },
      { z: -0.44, rx: 0.032, ry: 0.03, cx: 0.165 },
    ],
  },
  // A crest of two plumes, which is what reads as fire at distance.
  {
    shape: 'loft',
    axis: 'y',
    segments: 6,
    rgb: PLATE.phoenix,
    rings: [
      { z: -0.32, rx: 0.016, ry: 0.01, cx: 0.22 },
      { z: -0.16, rx: 0.012, ry: 0.008, cx: 0.26 },
      { z: -0.02, rx: 0.004, ry: 0.003, cx: 0.28 },
    ],
  },
  // The tail fan: three feathers, splayed and swept up.
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: PLATE.phoenix,
    rings: [
      { z: 0.2, rx: 0.022, ry: 0.03, cx: 0.04 },
      { z: 0.4, rx: 0.016, ry: 0.022, cx: 0.1 },
      { z: 0.54, rx: 0.005, ry: 0.008, cx: 0.15 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: LIMB.phoenix,
    rings: [
      { z: 0.2, rx: 0.02, ry: 0.026, cx: 0.05, cy: -0.055 },
      { z: 0.42, rx: 0.014, ry: 0.018, cx: 0.09, cy: -0.085 },
      { z: 0.52, rx: 0.005, ry: 0.007, cx: 0.13, cy: -0.1 },
    ],
  },
  {
    shape: 'loft',
    axis: 'y',
    segments: 7,
    rgb: LIMB.phoenix,
    mirrorX: true,
    rings: [
      { z: 0.2, rx: 0.02, ry: 0.026, cx: 0.05, cy: 0.055 },
      { z: 0.42, rx: 0.014, ry: 0.018, cx: 0.09, cy: 0.085 },
      { z: 0.52, rx: 0.005, ry: 0.007, cx: 0.13, cy: 0.1 },
    ],
  },
  // Eyes.
  { shape: 'box', center: [-0.036, -0.43, 0.19], size: [0.018, 0.016, 0.016], rgb: EYE },
  { shape: 'box', center: [0.036, -0.43, 0.19], size: [0.018, 0.016, 0.016], rgb: EYE },
];

/** Three feather panels on the +x side, each a tapered, swept, lofted wing. */
const PHOENIX_LIMBS: readonly MeshShape[] = [
  {
    shape: 'loft',
    axis: 'x',
    segments: 10,
    rgb: LIMB.phoenix,
    rings: [
      { z: 0.04, rx: 0.13, ry: 0.022, cx: -0.02, cy: 0.07 },
      { z: 0.24, rx: 0.11, ry: 0.018, cx: 0.02, cy: 0.09 },
      { z: 0.42, rx: 0.075, ry: 0.012, cx: 0.06, cy: 0.1 },
      { z: 0.5, rx: 0.03, ry: 0.005, cx: 0.1, cy: 0.1 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: HIDE.phoenix,
    rings: [
      { z: 0.04, rx: 0.13, ry: 0.018, cx: -0.03, cy: 0.03 },
      { z: 0.22, rx: 0.11, ry: 0.015, cx: 0.0, cy: 0.045 },
      { z: 0.4, rx: 0.07, ry: 0.01, cx: 0.04, cy: 0.05 },
      { z: 0.47, rx: 0.028, ry: 0.005, cx: 0.08, cy: 0.05 },
    ],
  },
  {
    shape: 'loft',
    axis: 'x',
    segments: 9,
    rgb: PLATE.phoenix,
    rings: [
      { z: 0.04, rx: 0.115, ry: 0.014, cx: -0.04, cy: -0.01 },
      { z: 0.2, rx: 0.095, ry: 0.011, cx: -0.01, cy: 0.0 },
      { z: 0.36, rx: 0.06, ry: 0.008, cx: 0.02, cy: 0.0 },
      { z: 0.42, rx: 0.024, ry: 0.004, cx: 0.06, cy: 0.0 },
    ],
  },
];

const BODIES: Record<BossKind, readonly MeshShape[]> = {
  phoenix: PHOENIX_BODY,
  godzilla: GODZILLA_BODY,
  kong: KONG_BODY,
};

const LIMBS: Record<BossKind, readonly MeshShape[]> = {
  phoenix: PHOENIX_LIMBS,
  godzilla: GODZILLA_LIMBS,
  kong: KONG_LIMBS,
};

export function bossMesh(kind: BossKind): AircraftMesh {
  // A bevel of 0.8% of the model's own size: a chamfer the eye reads on a plate
  // or a boxed brow, and a rounding nobody resolves on a loft's own curve.
  return detailedMesh(BODIES[kind], 0.008);
}

/**
 * The limbs for one side.
 *
 * A loft is mirrored with its own flag (which also reverses its winding, so the
 * front face stays outside), and a box is the same box with its x centre
 * negated. Neither costs a second copy of the geometry in this file.
 */
export function bossLimbMesh(kind: BossKind, side: 1 | -1 = 1): AircraftMesh {
  const parts =
    side === 1
      ? LIMBS[kind]
      : LIMBS[kind].map((part) =>
          part.shape === 'loft'
            ? { ...part, mirrorX: !part.mirrorX }
            : { ...part, center: [-part.center[0], part.center[1], part.center[2]] as const },
        );
  return detailedMesh(parts, 0.008);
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
