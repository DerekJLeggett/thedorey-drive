/**
 * The room's foe, drawn: a fire bird out of boxes, and the matrices that put it
 * where the room says it is and beat its wings.
 *
 * The room decides everything about the phoenix (`host/room.mjs`): where it
 * patrols, when it spits, how much paint it has left. This module is the drawing
 * half, kept out of the component for the reason `paintball-model` is — a mesh
 * and a matrix are data a test can check, while the component owns the GL
 * program, the buffers and the clock.
 *
 * It is built here and not borrowed from the flier mesh on purpose. The room has
 * to describe the foe to a page that has never heard of it (one extra `fly` row,
 * so an old page at least shows something moving), but a page that DOES know
 * about it should not draw a Cessna: this is a bird, with a body, two wings that
 * flap from the shoulder, and a tail fan.
 *
 * Units are the bird's own wingspan (1.0 across x), nose at -y, exactly like the
 * aeroplane in `world-view/aircraft-model`.
 */
import type { AircraftMesh, Mat4 } from '../world-view/aircraft-model';
import {
  aircraftMesh,
  aircraftModelMatrix,
  mat4Multiply,
  mat4RotationY,
} from '../world-view/aircraft-model';

/**
 * The id the room gives its foe in `players`.
 *
 * The wire's one marker: a row with this id is the phoenix, not a person. The
 * page uses it to take the bird out of the player list, out of the flier list
 * and out of the scoreboard's count, and to draw it as this model instead.
 */
export const PHOENIX_ROOM_ID = 'phoenix';

/**
 * How wide it is drawn, in metres: the room's own 12 m hit radius, doubled.
 *
 * Sized to the fight rather than to the sky. A bird drawn at a fanciful 60 m
 * would look hittable from places a ball cannot reach, and the body the room
 * tests a ball against IS 12 m across, so the silhouette and the rule agree.
 */
export const PHOENIX_SPAN_M = 24;

/** Body, neck, head, beak and a tail fan. Everything but the wings. */
const BODY_PARTS = [
  // The trunk, long along the flight axis.
  { center: [0, 0.04, 0] as const, size: [0.16, 0.46, 0.14] as const },
  // Neck, reaching forward and up out of the chest.
  { center: [0, -0.2, 0.09] as const, size: [0.09, 0.16, 0.09] as const },
  // Head.
  { center: [0, -0.32, 0.15] as const, size: [0.1, 0.12, 0.1] as const },
  // Beak.
  { center: [0, -0.41, 0.13] as const, size: [0.04, 0.09, 0.04] as const },
  // Tail fan.
  { center: [0, 0.36, 0.05] as const, size: [0.22, 0.36, 0.03] as const },
  // One plume standing out of the fan, which is what reads as fire at distance.
  { center: [0, 0.52, 0.1] as const, size: [0.06, 0.2, 0.02] as const },
];

/**
 * One wing, on the +x side, in two panels.
 *
 * Its pivot is the model's own origin — the shoulder — because a wing that
 * rotated about its own middle would saw through the body as it flapped.
 *
 * The tip is at exactly 0.5, so the two wings are 1.0 across and `spanMetres`
 * is the wingspan rather than something a caller has to correct: the first
 * version reached 0.6 and drew a 24 m bird 28.8 m wide, which is a silhouette
 * that promises hits the room's 12 m body refuses.
 */
const WING_PARTS = [
  { center: [0.19, 0, 0.02] as const, size: [0.38, 0.26, 0.03] as const },
  { center: [0.44, -0.04, 0.02] as const, size: [0.12, 0.18, 0.02] as const },
];

export function phoenixMesh(): AircraftMesh {
  return aircraftMesh(BODY_PARTS);
}

/**
 * A wing for one side.
 *
 * The box builder is axis-aligned, so a side is the same two boxes with their x
 * centres negated: no mirroring of winding or normals, which a rotation or a
 * negative scale would have cost.
 */
export function phoenixWingMesh(side: 1 | -1 = 1): AircraftMesh {
  return aircraftMesh(
    WING_PARTS.map((part) => ({
      center: [side * part.center[0], part.center[1], part.center[2]] as const,
      size: part.size,
    })),
  );
}

export interface PhoenixPose {
  lat: number;
  lon: number;
  /** Metres above the STREET; the caller adds the ground under it. */
  altitudeMetres: number;
  /** Degrees clockwise from north. */
  headingDeg: number;
}

function baseMatrix(pose: PhoenixPose): Mat4 {
  return aircraftModelMatrix({
    lat: pose.lat,
    lon: pose.lon,
    altitudeMetres: Math.max(0, pose.altitudeMetres),
    headingDeg: pose.headingDeg,
    spanMetres: PHOENIX_SPAN_M,
  });
}

/**
 * The body's placement, tilted a little with the stroke.
 *
 * A giant bird that holds perfectly level while its wings beat is a kite on a
 * wire; the small roll about its own forward axis is what makes the whole shape
 * answer the wings.
 */
export function phoenixBodyMatrix(pose: PhoenixPose, flapDeg = 0): Mat4 {
  return mat4Multiply(baseMatrix(pose), mat4RotationY((flapDeg * 0.12 * Math.PI) / 180));
}

/**
 * One wing's placement.
 *
 * The wing mesh extends along ±x from the shoulder, so a rotation about the
 * model's forward (y) axis lifts the tip. The two sides take OPPOSITE rotations
 * for both tips to rise on the same downstroke, which is why the sign is the
 * side's and not the flap's.
 */
export function phoenixWingMatrix(pose: PhoenixPose, side: 1 | -1, flapDeg: number): Mat4 {
  return mat4Multiply(baseMatrix(pose), mat4RotationY((-side * flapDeg * Math.PI) / 180));
}

/**
 * The flap, in degrees, from a clock in milliseconds.
 *
 * 5.2 rad/s is about one beat every 1.2 s with a 30° swing: slow enough to read
 * as a heavy bird rather than a sparrow, fast enough that it is obviously alive
 * at the chase camera's distance.
 */
export function phoenixFlapDegrees(elapsedMs: number): number {
  const seconds = Number.isFinite(elapsedMs) ? elapsedMs / 1000 : 0;
  return 30 * Math.sin(seconds * 5.2);
}

type Rgb = [number, number, number];

const BODY_RGB: Rgb = [232, 88, 16];
const WING_RGB: Rgb = [251, 146, 24];

/** Ember for the body, flame for the wings: two tones, because one is a blob. */
export function phoenixBodyColor(): Rgb {
  return BODY_RGB.map((channel) => channel / 255) as Rgb;
}

export function phoenixWingColor(): Rgb {
  return WING_RGB.map((channel) => channel / 255) as Rgb;
}
