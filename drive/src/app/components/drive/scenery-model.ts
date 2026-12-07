/**
 * The street's own furniture as bodies: a fire hydrant, and where the ones on
 * this road stand.
 *
 * The page already draws every OSM prop it reads — `parseStreetFurniture` keeps
 * hydrants, lamps, benches, crossings and the rest, and the symbol layer puts a
 * sprite at each one. A sprite is anchored at the prop's base and has no height,
 * which is fine for a crossing stripe from above and wrong for the two things a
 * driver gets close enough to hit: at the hood camera a hydrant isn't there at
 * all, it's a picture lying on the pavement.
 *
 * Trees took this route already (`treeCanopyCollection` → a fill-extrusion
 * canopy), which is why this module is hydrants ONLY: a canopy is a shape a
 * fill-extrusion can carry, and a hydrant's barrel, collar and cap are not. What
 * it replaces is the hydrant's sprite, and only while the hydrant is standing —
 * a knocked one keeps its sprite, because a body on its side is a picture the
 * sprite already draws well and the physics has already thrown it somewhere the
 * mesh layer has no instance for.
 *
 * Kept out of the component for the same reason as `vehicle-model`: jsdom has no
 * WebGL, and the mesh, the size and the yaw are data a unit test can hold.
 */
import type { AircraftMesh, Mat4 } from '../world-view/aircraft-model';
import { beveledAircraftMesh } from '../world-view/aircraft-model';
import type { StreetFurniture } from '../../services/city-drive.util';
import type { VehiclePlacement } from './vehicle-model';
import { vehicleModelMatrix } from './vehicle-model';

/**
 * How tall a hydrant is drawn: 0.9 m, which is a real one beside a kerb.
 *
 * The mesh below is built in units of the hydrant's own height, so this is the
 * ONE number to change: every part scales with it, and `hydrantModelMatrix`
 * hands it to the same matrix arithmetic a car uses.
 */
export const HYDRANT_HEIGHT_M = 0.9;

interface BoxPart {
  center: readonly [number, number, number];
  size: readonly [number, number, number];
}

/**
 * A hydrant in five boxes, one unit tall.
 *
 * A real one is a casting, not a stack of prisms — but at 0.9 m and a few dozen
 * pixels the silhouette is the whole read: a wide foot, a narrow barrel, the
 * collar, the domed cap, and the two nozzles that stick out far enough to be the
 * thing that makes it a hydrant rather than a bollard.
 */
const HYDRANT_PARTS: readonly BoxPart[] = [
  // The foot, bolted to the pavement.
  { center: [0, 0, 0.065], size: [0.62, 0.56, 0.13] },
  // The barrel.
  { center: [0, 0, 0.37], size: [0.34, 0.32, 0.48] },
  // The side nozzles, the one asymmetric read at this size.
  { center: [0, 0, 0.48], size: [0.58, 0.16, 0.13] },
  // The collar under the cap.
  { center: [0, 0, 0.66], size: [0.44, 0.42, 0.08] },
  // The cap.
  { center: [0, 0, 0.8], size: [0.26, 0.25, 0.2] },
];

/** The hydrant mesh: one unit tall, standing on z = 0. */
export function hydrantMesh(): AircraftMesh {
  // A hydrant is a casting, so the edges of its boxes get a chamfer: at the
  // hood camera the rounding is most of what separates it from a bollard.
  return beveledAircraftMesh(HYDRANT_PARTS, 0.03);
}

/**
 * A hydrant's paint.
 *
 * The red the eye expects, because this is the one prop on the street whose
 * colour is a convention rather than a choice — and the one thing a driver
 * should be able to pick out of a pavement at a glance.
 */
const HYDRANT_RGB: [number, number, number] = [196, 30, 58];

export function hydrantColor(): [number, number, number] {
  return HYDRANT_RGB.map((channel) => channel / 255) as [number, number, number];
}

export interface HydrantPlacement {
  lat: number;
  lon: number;
  headingDeg: number;
  altitudeMetres?: number;
}

/**
 * Where one hydrant's body goes.
 *
 * The same `T * R * S` a car uses, with the hydrant's HEIGHT as the scale: the
 * mesh is one unit tall, so the matrix is the whole of "make it 0.9 m".
 */
export function hydrantModelMatrix(placement: HydrantPlacement): Mat4 {
  return vehicleModelMatrix({
    lat: placement.lat,
    lon: placement.lon,
    headingDeg: placement.headingDeg,
    lengthMetres: HYDRANT_HEIGHT_M,
    altitudeMetres: placement.altitudeMetres,
  } satisfies VehiclePlacement);
}

/**
 * A hydrant's yaw, from its own id.
 *
 * Real hydrants face their nozzles at the street, and a row of them all turned
 * the same way reads as a fence. The id is stable (it is the OSM node), so a
 * hydrant does not spin when the road is re-read.
 */
export function hydrantHeading(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 360;
}

/**
 * The hydrants on this road that are still standing.
 *
 * A knocked one is left to the sprite layer on purpose: the page's own physics
 * has taken its body somewhere (`propPoses`) or, from a build without physics,
 * it lies over at its kerb — and a mesh drawn upright under a sprite that says
 * the prop is down is two answers to one question. Silent for every other kind:
 * this module draws hydrants, and the rest of the street is a symbol layer.
 */
export function hydrantsFor(
  furniture: readonly StreetFurniture[],
  knocked: ReadonlySet<string>,
): StreetFurniture[] {
  return furniture.filter((item) => item.kind === 'fire_hydrant' && !knocked.has(item.id));
}
