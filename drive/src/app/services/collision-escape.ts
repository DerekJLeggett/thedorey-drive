/**
 * What a car does when a building stops it — the DECISIONS, with no map in them.
 *
 * The drive's collision test is a MapLibre query (`buildingCollisionAt` in the
 * component), so the policy on top of it used to live in the tick where nothing
 * could check it: the bench found the three ways a car could be left stuck and
 * the fixes were all in the same hundred lines of `tick`. This module is those
 * policies as arithmetic — how much of a blocked step to still take, how far to
 * back a car out of a footprint, how far to shuffle its nose — so a test can
 * drive a wall that is just a number.
 *
 * No imports on purpose: it is plain maths, and a `node --test` file can read it
 * straight from the TypeScript.
 */

/** Fractions of a blocked step the car may still take to end up FLUSH. */
export const TUCK_SCALES: readonly number[] = [0.5, 0.25, 0.1];

/**
 * Metres a push-out backs the car per trial, and the furthest it will go.
 *
 * Half a metre is a step a driver reads as a nudge off the wall; two car lengths
 * is beyond anything a footprint can swallow in one frame (0.86 m at 70 mph),
 * and if four metres is not enough the car stays where it is rather than being
 * thrown down the street.
 */
export const PUSH_OUT_STEP_M = 0.5;
export const PUSH_OUT_MAX_M = 4;

/**
 * Degrees per second a car held by a wall may shuffle its nose round.
 *
 * The room's own `WALL_TURN_DEG_PER_SEC`, for the room's own reason: the nose is
 * priced by speed (`stepVehicle`) and a wall stops the speed, so without this a
 * car at rest against a building can never steer away from it. A slow shuffle,
 * never a turntable.
 */
export const WALL_SHUFFLE_DEG_PER_SEC = 24;

/** Below this a step is a rounding error, not a move. */
export const MIN_STEP_M = 0.001;

/** A steering axis under this is not a decision the driver made. */
export const STEER_DEAD_ZONE = 0.05;

/** The longest frame a turn is priced on, in seconds: a stall must not spin. */
export const MAX_TURN_SEC = 0.05;

/**
 * The largest fraction of a blocked step that still fits, or null for none.
 *
 * A blocked step used to be dropped WHOLE, so the car ended the frame as deep
 * into the footprint as one frame of travel (0.86 m at 70 mph) — embedded, not
 * merely stopped. `clearAt` answers "would a step of this many metres leave the
 * body out of every footprint?", so the answer here is the longest step that
 * does, and the car finishes flush against the wall instead of inside it.
 */
export function tuckTowardWall(
  stepM: number,
  clearAt: (stepM: number) => boolean,
): number | null {
  if (!Number.isFinite(stepM)) {
    return null;
  }
  for (const scale of TUCK_SCALES) {
    const step = stepM * scale;
    if (Math.abs(step) < MIN_STEP_M) {
      return null;
    }
    if (clearAt(step)) {
      return step;
    }
  }
  return null;
}

/**
 * Back a car that is INSIDE a footprint out the way it came in, in metres.
 *
 * The collision test can miss a crossing — a tile that lands under a car that
 * was clear, or a frame that slips between two of its samples — and a body whose
 * centre is inside a footprint answers "wall" to every direction there is:
 * forward, sideways, and the shuffle. Backing out in half metres puts the car on
 * the near side of the wall in one frame: a bump, not a weld. The answer is the
 * SHORTEST back-step that clears, and negative because it is backwards.
 */
export function backOutOfFootprint(clearAt: (backM: number) => boolean): number | null {
  for (let back = PUSH_OUT_STEP_M; back <= PUSH_OUT_MAX_M + PUSH_OUT_STEP_M / 2; back += PUSH_OUT_STEP_M) {
    if (clearAt(back)) {
      return -back;
    }
  }
  return null;
}

/**
 * The bearing a held car's nose shuffles to this frame, or null for no turn.
 *
 * `clearAtBearing` is asked whether the body would be free at that bearing, so a
 * wheel can never rotate a corner into the wall it is standing against. A steady
 * steering axis turns the nose at `WALL_SHUFFLE_DEG_PER_SEC`; a frame that ran
 * long is priced at `MAX_TURN_SEC` so a stalled tab cannot whip the car round.
 */
export function shuffleNose(
  bearingDeg: number,
  steering: number,
  dtSec: number,
  clearAtBearing: (bearingDeg: number) => boolean,
): number | null {
  if (!(Math.abs(steering) >= STEER_DEAD_ZONE) || !Number.isFinite(bearingDeg)) {
    return null;
  }
  const turn =
    Math.sign(steering) *
    WALL_SHUFFLE_DEG_PER_SEC *
    Math.min(Math.max(Number.isFinite(dtSec) ? dtSec : 0, 0), MAX_TURN_SEC);
  const trial = (((bearingDeg + turn) % 360) + 360) % 360;
  return clearAtBearing(trial) ? trial : null;
}
