/**
 * The 3D half of the drive page's multiplayer vehicles: a car, a flier's plane,
 * and the matrix arithmetic that puts each at a reported position and heading.
 *
 * This mirrors `world-view/aircraft-model.ts` on purpose — the same mercator
 * conventions, the same column-major mat4 helpers and the same Lambert shaders —
 * because the drive page and the world page are looking at the same map. What is
 * different is the thing being drawn and what the two pages know about it: an
 * ADS-B row arrives with a track and an altitude, a race room's player arrives
 * with a bearing, a speed and a mode, and a car sits on the ground either way.
 * The plane is the SAME mesh the world page draws, so a flier in a room and an
 * aircraft overhead are one aeroplane in two places.
 *
 * Kept out of the component because jsdom has no WebGL: the mesh, the matrices,
 * the scale and the colours are data a unit test can check, while the component
 * owns the GL program, the buffers and the repaint.
 */
import type { TrafficTone } from '../../services/city-drive.util';
import type { AircraftMesh, Mat4, MeshShape } from '../world-view/aircraft-model';
import {
  aircraftModelMatrix,
  beveledAircraftMesh,
  detailedAirplaneMesh,
  detailedMesh,
  mat4Multiply,
  mat4RotationY,
  mat4RotationZ,
  mat4Scale,
  mat4Translation,
  mercatorUnitsPerMetre,
  mercatorX,
  mercatorY,
} from '../world-view/aircraft-model';
import { kenneySedan } from './sedan-mesh.generated';

export const VEHICLE_MODEL_LAYER_ID = 'multiplayer-player-models';

/**
 * One box part, in units of the car's own LENGTH (1.0 front to back).
 *
 * Structurally the same shape `aircraftMesh` takes, so the box-building code is
 * written once for both pages rather than copied per model.
 */
interface BoxPart {
  center: readonly [number, number, number];
  size: readonly [number, number, number];
}

/**
 * A car, with its palette as per-vertex colour.
 *
 * The body used to be five boxes, and that was the right answer while the page
 * had no model to draw: a box with wheels reads as a car at fourteen pixels and
 * costs nineteen vertices. It is not right at the hood camera, where the thing
 * filling the screen is a crate with no windscreen. So the mesh is Kenney's
 * Car Kit saloon — CC0, so it can be baked into this repository and the bundle
 * with no licence question — reduced to typed arrays by
 * `scripts/bake-kenney-vehicle.mjs` (see `sedan-mesh.generated.ts`).
 *
 * The colours matter as much as the shape: `paintChannel` in the bake turns a
 * SATURATED face white, so the player's own paint arrives through `uColor` and
 * tints it, while glass, tyres and chrome keep their shade and darken under
 * that same colour. That is why the shader has a per-vertex colour at all.
 */
export interface VehicleMesh {
  positions: Float32Array;
  normals: Float32Array;
  /** 0…255 per channel, drawn with `gl.UNSIGNED_BYTE` and normalised. */
  colours: Uint8Array;
  indices: Uint16Array;
  /** Baked ambient occlusion, when the mesh has it (the baked saloon does not). */
  shade?: Float32Array;
}

/**
 * A blob shadow, welded onto the car's own mesh.
 *
 * The layer has no blending and this is the cheapest way to ground a car: four
 * vertices at the road, a near-black palette entry, drawn in the same call as
 * the body. It is not a shadow — it cannot soften its edge — but at the chase
 * camera a car with a dark patch under it reads as sitting on the asphalt, and
 * one without reads as a sticker pasted over the street.
 *
 * It travels as part of the DETAIL mesh only: beyond `CAR_DETAIL_PIXELS` the
 * patch is a pixel and the simple tier has nothing to ground. The half-extents
 * are the caller's, because a monster truck is wider than a saloon and a patch
 * that stops short of the tyres puts the car back in the air.
 */
function withBlobShadow(baked: VehicleMesh, halfWidth = 0.42, halfLength = 0.56): VehicleMesh {
  const shadow = [
    -halfWidth, -halfLength, 0.012,
    halfWidth, -halfLength, 0.012,
    halfWidth, halfLength, 0.012,
    -halfWidth, halfLength, 0.012,
  ];
  const shadowNormal = [0, 0, 1];
  const shadowColour = [14, 16, 20];
  const base = baked.positions.length / 3;
  const positions = new Float32Array(baked.positions.length + shadow.length);
  positions.set(baked.positions, 0);
  positions.set(shadow, baked.positions.length);
  const normals = new Float32Array(baked.normals.length + 12);
  normals.set(baked.normals, 0);
  for (let corner = 0; corner < 4; corner += 1) {
    normals.set(shadowNormal, baked.normals.length + corner * 3);
  }
  const colours = new Uint8Array(baked.colours.length + 12);
  colours.set(baked.colours, 0);
  for (let corner = 0; corner < 4; corner += 1) {
    colours.set(shadowColour, baked.colours.length + corner * 3);
  }
  const indices = new Uint16Array(baked.indices.length + 6);
  indices.set(baked.indices, 0);
  // Counter-clockwise seen from above, so the quad's +z normal is the one lit.
  indices.set([base, base + 1, base + 2, base, base + 2, base + 3], baked.indices.length);
  return { positions, normals, colours, indices };
}

/** The car mesh: one unit long along y, nose at -1, wheels at z = 0. */
export function vehicleMesh(): VehicleMesh {
  const baked = kenneySedan();
  return withBlobShadow({
    positions: baked.positions,
    // The bake stores UNIT normals as floats in −1…1, so they are already in
    // the form `aNormal` takes. They used to be divided by 127 (a leftover from
    // a signed-byte packing the bake no longer does), which left every normal
    // near zero: `normalize` then amplified noise and the car shaded like a
    // crumpled crystal — invisible while the palette was also broken black
    // (measured in a full-size inspection frame, 2026-12-07).
    normals: baked.normals,
    // The bake stores the palette as 0…1 floats (`scripts/bake-kenney-
    // vehicle.mjs`), and the attribute is drawn as NORMALISED UNSIGNED_BYTE, so
    // the conversion is a SCALE, not a clamp: rounding 0…1 to an integer byte
    // made every car's white body 0 and every car black, which is what a
    // full-size inspection frame showed (2026-12-07).
    colours: Uint8Array.from(baked.colours, (value) =>
      Math.max(0, Math.min(255, Math.round(value * 255))),
    ),
    indices: baked.indices,
  });
}

/**
 * The black-and-white a cruiser wears: body dark, doors and roof white.
 *
 * `vehicleMesh`'s paint faces are white so a player's colour can tint them. A
 * police car is the one body that does not want a tint: its livery IS the two
 * colours, so the palette is baked here and the draw call passes white.
 */
function policeLivery(body: VehicleMesh): Uint8Array {
  const colours = new Uint8Array(body.colours);
  const vertices = body.positions.length / 3;
  for (let vertex = 0; vertex < vertices; vertex += 1) {
    const at = vertex * 3;
    // Paint only: the bake turned every saturated face white, while glass,
    // tyres, chrome and the blob shadow kept their own shade.
    if (colours[at] < 245 || colours[at + 1] < 245 || colours[at + 2] < 245) {
      continue;
    }
    const x = body.positions[at];
    const y = body.positions[at + 1];
    const z = body.positions[at + 2];
    const door = Math.abs(x) > 0.18 && y > -0.26 && y < 0.24 && z > 0.04 && z < 0.4;
    const roof = z > 0.35 && z < 0.78 && y > -0.3 && y < 0.24;
    const white = door || roof;
    colours[at] = white ? 238 : 18;
    colours[at + 1] = white ? 242 : 24;
    colours[at + 2] = white ? 248 : 34;
  }
  return colours;
}

/** The push bar and spotlight that say "police" even before the roof bar. */
const POLICE_TRIM_PARTS: MeshShape[] = [
  // Steel, not the body's near-black: a black push bar on a black bonnet is
  // invisible at the distance a cruiser is usually seen (measured 2026-12-08).
  { shape: 'box', center: [0, -0.535, 0.24], size: [0.54, 0.055, 0.055], rgb: [154, 162, 174] },
  { shape: 'box', center: [-0.18, -0.51, 0.17], size: [0.04, 0.04, 0.24], rgb: [154, 162, 174] },
  { shape: 'box', center: [0.18, -0.51, 0.17], size: [0.04, 0.04, 0.24], rgb: [154, 162, 174] },
  { shape: 'box', center: [-0.26, -0.28, 0.53], size: [0.08, 0.07, 0.07], rgb: [246, 232, 180] },
];

/**
 * A cruiser: the saloon body in black-and-white, with a push bar and spotlight.
 *
 * It shares the saloon's proportions and wheels because a police car IS a
 * saloon; what changes is the livery and the fittings. The roof bar stays its
 * own mesh (`policeLightMesh`) because it has to strobe while this body does
 * not, and the shadow is already welded to the body by `vehicleMesh`.
 */
export function policeMesh(): VehicleMesh {
  const body = vehicleMesh();
  const trim = detailedMesh(POLICE_TRIM_PARTS, 0.008);
  const base = body.positions.length / 3;
  const positions = new Float32Array(body.positions.length + trim.positions.length);
  positions.set(body.positions, 0);
  positions.set(trim.positions, body.positions.length);
  const normals = new Float32Array(body.normals.length + trim.normals.length);
  normals.set(body.normals, 0);
  normals.set(trim.normals, body.normals.length);
  const paint = policeLivery(body);
  // `detailedMesh` always writes a palette; the annotation is optional because
  // the aircraft builder also feeds parts that do not need one.
  const trimColours = trim.colours ?? new Uint8Array(trim.positions.length);
  const colours = new Uint8Array(paint.length + trimColours.length);
  colours.set(paint, 0);
  colours.set(trimColours, paint.length);
  const indices = new Uint16Array(body.indices.length + trim.indices.length);
  indices.set(body.indices, 0);
  for (let index = 0; index < trim.indices.length; index += 1) {
    indices[body.indices.length + index] = trim.indices[index] + base;
  }
  return { positions, normals, colours, indices };
}

/**
 * A monster truck on the road, built from the same vocabulary as the monsters.
 *
 * The street's other body, and the reason it exists is proportion: a saloon's
 * roof reaches a person's chest and its wheels are ankle-high, so the traffic
 * reads as one repeated silhouette. A monster truck is the opposite of all that
 * — 1.5 m tyres, a chassis at waist height, a cab above head height with a roll
 * bar on top — and beside it every saloon is visibly a car rather than "the car
 * model". The reference for the shape is a monster truck; like the monsters, it
 * is drawn here in lofts rather than imported, because the models this page can
 * ship are the ones this repository owns.
 *
 * Units are the car's own length (1.0 nose to tail, nose at -y), though it is
 * DRAWN at `MONSTER_TRUCK_LENGTH_M`. The palette keeps the same contract as the
 * bake: white body so a paint tints it, dark glass and tyres, warm headlights.
 */
function truckWheel(y: number, mirror: boolean): MeshShape {
  return {
    shape: 'loft',
    axis: 'x',
    // Rounded shoulders rather than a drum: a cylinder's rim catches no light at
    // all from above, and a monster truck's sidewall is half its silhouette.
    segments: 16,
    rings: [
      { z: 0.225, rx: 0.142, ry: 0.142, cx: y, cy: 0.165 },
      { z: 0.243, rx: 0.165, ry: 0.165, cx: y, cy: 0.165 },
      { z: 0.357, rx: 0.165, ry: 0.165, cx: y, cy: 0.165 },
      { z: 0.375, rx: 0.142, ry: 0.142, cx: y, cy: 0.165 },
    ],
    rgb: [30, 32, 36],
    mirrorX: mirror,
  };
}

const TRUCK_PARTS: readonly MeshShape[] = [
  // Four tyres: 0.33 units tall, which at `MONSTER_TRUCK_LENGTH_M` is 1.8 m of
  // wheel — the one measurement that makes the rest of the body read as raised.
  truckWheel(-0.30, false),
  truckWheel(-0.30, true),
  truckWheel(0.30, false),
  truckWheel(0.30, true),
  { shape: 'box', center: [0, 0.02, 0.34], size: [0.44, 0.8, 0.2], rgb: [255, 255, 255] },
  { shape: 'box', center: [0, -0.3, 0.42], size: [0.4, 0.24, 0.12], rgb: [255, 255, 255] },
  { shape: 'box', center: [0, 0.1, 0.55], size: [0.38, 0.32, 0.22], rgb: [255, 255, 255] },
  { shape: 'box', center: [0, -0.065, 0.56], size: [0.33, 0.02, 0.13], rgb: [82, 98, 118] },
  { shape: 'box', center: [0.193, 0.08, 0.56], size: [0.02, 0.24, 0.12], rgb: [82, 98, 118] },
  { shape: 'box', center: [-0.193, 0.08, 0.56], size: [0.02, 0.24, 0.12], rgb: [82, 98, 118] },
  // Roll cage over the rear of the cab: uprights OUTSIDE the cab's own sides
  // (0.196 against 0.19) rising from inside the body to a cross tube. A bar
  // hovering over the roof — the first attempt — is a roof rack, not a cage.
  { shape: 'box', center: [0, 0.22, 0.72], size: [0.42, 0.05, 0.05], rgb: [62, 66, 72] },
  { shape: 'box', center: [0.196, 0.22, 0.62], size: [0.04, 0.04, 0.2], rgb: [62, 66, 72] },
  { shape: 'box', center: [-0.196, 0.22, 0.62], size: [0.04, 0.04, 0.2], rgb: [62, 66, 72] },
  // Bumper and lamps overlap the panels they sit on: a 2 cm gap is 10 cm at
  // this scale, and a floating lamp reads as a part that fell off.
  { shape: 'box', center: [0, -0.435, 0.32], size: [0.46, 0.07, 0.1], rgb: [62, 66, 72] },
  { shape: 'box', center: [0.13, -0.425, 0.41], size: [0.07, 0.03, 0.05], rgb: [245, 236, 200] },
  { shape: 'box', center: [-0.13, -0.425, 0.41], size: [0.07, 0.03, 0.05], rgb: [245, 236, 200] },
  { shape: 'box', center: [0.14, 0.425, 0.34], size: [0.08, 0.03, 0.05], rgb: [190, 55, 55] },
  { shape: 'box', center: [-0.14, 0.425, 0.34], size: [0.08, 0.03, 0.05], rgb: [190, 55, 55] },
];

/** The street's second body, with the blob under it. */
export function monsterTruckMesh(): VehicleMesh {
  const mesh = detailedMesh(TRUCK_PARTS, 0.006);
  return withBlobShadow(
    {
      positions: mesh.positions,
      normals: mesh.normals,
      colours: mesh.colours ?? new Uint8Array(mesh.positions.length),
      indices: mesh.indices,
      shade: mesh.shade,
    },
    0.5,
    0.55,
  );
}

/**
 * How long the truck is drawn, in metres.
 *
 * Longer than `VEHICLE_LENGTH_M` and not merely because the reference is: its
 * proportions are the length's, so scaling 4.6 m would make a compact tractor
 * with the same wheels as a saloon. 5.4 m is a full-size American pickup's
 * length under a raised body, which is the thing the shape is.
 */
export const MONSTER_TRUCK_LENGTH_M = 5.4;

export type TrafficBody = 'saloon' | 'truck';

/**
 * Which body the nth car on the road wears.
 *
 * Every fourth car: often enough that a street of a dozen has three, rare enough
 * that the traffic still looks like traffic rather than a monster-truck rally.
 * It is a pure function of the car's index so the choice survives a repaint —
 * a car that swaps body between frames would be worse than a street of saloons.
 */
export function trafficBodyAt(index: number): TrafficBody {
  const seat = Number.isFinite(index) ? Math.abs(Math.trunc(index)) : 0;
  return seat % 4 === 3 ? 'truck' : 'saloon';
}

/**
 * The far car: five boxes and a palette, 114 vertices instead of 3,184.
 *
 * The saloon is 2,032 triangles. Below `CAR_DETAIL_PIXELS` on screen the whole
 * body is smaller than its own door handle, and the GPU is asked to shade every
 * one of those triangles for a shape nobody can resolve — at a 4.6 m car and
 * 0.5 m per pixel that is nine pixels of car. This tier keeps the silhouette
 * (body, cabin, two wheel bars, tail lights) so a distant car still reads as a
 * car, and drops everything that only exists when a person is standing next to
 * it.
 *
 * Colours follow the same palette contract as the bake: white body so the
 * player's paint tints it, dark glass and tyres, red lights.
 */
const SIMPLE_PARTS: readonly (BoxPart & { rgb: readonly [number, number, number] })[] = [
  { center: [0, 0, 0.22], size: [0.46, 0.9, 0.2], rgb: [255, 255, 255] },
  { center: [0, 0.04, 0.42], size: [0.4, 0.38, 0.2], rgb: [82, 98, 118] },
  { center: [0, -0.3, 0.08], size: [0.5, 0.18, 0.16], rgb: [32, 34, 40] },
  { center: [0, 0.32, 0.08], size: [0.5, 0.18, 0.16], rgb: [32, 34, 40] },
  { center: [0, 0.46, 0.3], size: [0.34, 0.05, 0.1], rgb: [190, 55, 55] },
];

export function simpleVehicleMesh(): VehicleMesh {
  const parts = SIMPLE_PARTS.map(({ center, size }) => ({ center, size }));
  // Beveled: the far car is small on screen, and the one thing that still reads
  // at nine pixels is its silhouette — a chamfered body keeps an edge to catch
  // the light where a hard box turns into a flat cut-out.
  const mesh = beveledAircraftMesh(parts, 0.03);
  const colours = new Uint8Array(mesh.positions.length);
  // A beveled part is not 24 vertices, so the palette follows the mesh's own
  // per-part ranges rather than an assumed count.
  (mesh.ranges ?? []).forEach((range, index) => {
    const rgb = SIMPLE_PARTS[index]?.rgb ?? [255, 255, 255];
    for (let vertex = range.start; vertex < range.start + range.count; vertex += 1) {
      colours.set(rgb, vertex * 3);
    }
  });
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    colours,
    indices: mesh.indices,
    shade: mesh.shade,
  };
}

/**
 * How many screen pixels of car are worth 2,032 triangles.
 *
 * MEASURED on the chase camera (this page at zoom 16.2, pitched 60°): the car at
 * the bottom of the frame is ~90 px long and one 200 m up the road is ~12 px.
 * Twenty-four pixels is the point where a door line is still a line rather than
 * aliasing; below it the box body is indistinguishable from the bake.
 */
export const CAR_DETAIL_PIXELS = 24;

/**
 * Which car mesh this frame should draw.
 *
 * A pure function of the car's length and the camera's scale, so the choice can
 * be checked without a browser: the caller measures metres-per-pixel ONCE per
 * frame (a `map.project` a car is not worth) and passes it in.
 */
export function carTier(
  lengthMetres: number,
  metresPerPixel: number,
): 'detail' | 'simple' {
  const length =
    Number.isFinite(lengthMetres) && lengthMetres > 0 ? lengthMetres : VEHICLE_LENGTH_M;
  const scale = Number.isFinite(metresPerPixel) && metresPerPixel > 0 ? metresPerPixel : 0.05;
  return length / scale >= CAR_DETAIL_PIXELS ? 'detail' : 'simple';
}

/**
 * How long a car is drawn, in metres: a real saloon.
 *
 * It used to be a ~14 px constant, and that is the one thing that made the
 * free-for-all unreadable as a place: a car that keeps its pixel size while the
 * buildings keep their metres is a go-kart at the chase camera and a bus at the
 * hood, so every comparison a person makes against a kerb, a lane or a doorway
 * is wrong. Buildings come from OpenStreetMap's own tags and the street from the
 * way's class, so the car is the one thing this page gets to choose the size of
 * — and 4.6 m is a saloon beside the 9.2 m of carriageway it drives on.
 *
 * There is deliberately no camera input: the length WAS priced from the zoom,
 * and a caller that still has a zoom to offer is answered with the car's own
 * metres. A far view draws small cars, which is what a far view looks like.
 */
export const VEHICLE_LENGTH_M = 4.6;

export function vehicleLengthMetres(): number {
  return VEHICLE_LENGTH_M;
}

/**
 * How wide a FLIER's model is drawn, in metres: a light aircraft's wingspan.
 *
 * This is the plane's one honest number, and unlike the car's length nothing
 * scales it: `aircraftMesh` is a unit wide, so 11 m is a Cessna beside the 9.2 m
 * of carriageway it flies over. The aircraft layer on the world page prices a
 * span from the zoom because an ADS-B dot has no size to trust; a room's flier
 * is a car-sized object in a street scene, so it keeps its metres.
 */
export const PLANE_SPAN_M = 11;

/**
 * The flier's mesh: a lofted aeroplane with a palette, not the four boxes the
 * world page draws.
 *
 * The world page's aeroplane stays cheap on purpose (an ADS-B dot is 26 px and
 * there are dozens); a room's flier is ONE model eleven metres across, which is
 * the same argument that gave the traffic a baked saloon instead of a crate.
 * See `AEROPLANE_PARTS` for the shape and the palette contract.
 */
export function planeMesh(): AircraftMesh {
  return detailedAirplaneMesh();
}

export interface PlanePlacement {
  lat: number;
  lon: number;
  /** Degrees clockwise from north, the way a player row reports its bearing. */
  headingDeg: number;
  /** The model's own wingspan in metres, which `PLANE_SPAN_M` prices. */
  spanMetres: number;
  /**
   * Metres above the GROUND the map draws under the model.
   *
   * A flier's caller adds the terrain height AND the room's `altitude`: z = 0
   * in a custom layer is sea level, so a plane at 70 m over Phoenix would be
   * drawn under the city without it (see `VehiclePlacement.altitudeMetres`).
   */
  altitudeMetres?: number;
  /** Nose attitude in degrees: positive climbs. The room's own `pitch` row. */
  pitchDeg?: number;
  /** Bank in degrees: positive is a right bank. Derived from the turn, not sent. */
  rollDeg?: number;
}

/**
 * Where one flier's model goes.
 *
 * `aircraftModelMatrix` already owns the mercator arithmetic, the heading and
 * the scale-about-the-origin order, so this is a typed bridge rather than a
 * second copy of it — and the same matrix the world page draws its aircraft
 * with.
 */
export function planeModelMatrix(placement: PlanePlacement): Mat4 {
  return aircraftModelMatrix({
    lat: placement.lat,
    lon: placement.lon,
    headingDeg: Number.isFinite(placement.headingDeg) ? placement.headingDeg : 0,
    spanMetres: placement.spanMetres,
    altitudeMetres: Number.isFinite(placement.altitudeMetres)
      ? Math.max(0, placement.altitudeMetres as number)
      : 0,
    pitchDeg: Number.isFinite(placement.pitchDeg) ? (placement.pitchDeg as number) : 0,
    rollDeg: Number.isFinite(placement.rollDeg) ? (placement.rollDeg as number) : 0,
  });
}

export interface VehiclePlacement {
  lat: number;
  lon: number;
  /** Degrees clockwise from north, the way a player row reports its bearing. */
  headingDeg: number;
  /** The model's own length in metres, which `vehicleLengthMetres` prices. */
  lengthMetres: number;
  /**
   * Metres above the GROUND the map draws under the model.
   *
   * A car sits at 0 (its wheels are the model's own z = 0) and a paintball
   * rides its own lobbed height above the street. The CALLER adds the ground's
   * elevation to this, because a custom layer's z = 0 is SEA LEVEL rather than
   * the terrain surface: MEASURED on the box (2026-12-04, `:8780`, Chromium on
   * its own GPU) a car at z = 0 projects 63 screen-heights BELOW the frame
   * (ndc y -125.9) while the same point at 397 m lands at ndc y 0.53, mid-frame
   * — so a model with no terrain height is drawn under a surface the camera is
   * standing on, and nothing 3D is on screen at all.
   */
  altitudeMetres?: number;
  /**
   * How far the car has rolled about its own long axis, in degrees.
   *
   * A wrecked car goes over rather than vanishing: the room reports health 0
   * and respawns a few seconds later, and a car that blinks out of a race reads
   * as a rendering fault. Rolled about the FORWARD axis (local y, because the
   * nose is at -y), 90° lays it on its side.
   */
  rollDeg?: number;
}

/**
 * Where one car's model goes: translate to its mercator position, turn it to its
 * heading, then size it.
 *
 * `T * R * S`, in that order, because the scale is about the model's own origin
 * — scaling before the translation would scale the position too, which is the
 * same trap the aircraft model's note spells out.
 */
export function vehicleModelMatrix(placement: VehiclePlacement): Mat4 {
  const units = mercatorUnitsPerMetre(placement.lat);
  const scale = Math.max(0.01, placement.lengthMetres) * units;
  const altitude = Number.isFinite(placement.altitudeMetres)
    ? (placement.altitudeMetres as number)
    : 0;
  const body = mat4Multiply(
    mat4Multiply(
      mat4Translation(mercatorX(placement.lon), mercatorY(placement.lat), altitude * units),
      mat4RotationZ(((placement.headingDeg || 0) * Math.PI) / 180),
    ),
    mat4Scale(scale),
  );
  // The roll is applied in the MODEL's own space, which is why it goes on the
  // right: a wreck lies over relative to the car, not relative to the map.
  const roll = Number.isFinite(placement.rollDeg) ? (placement.rollDeg as number) : 0;
  if (!roll) {
    return body;
  }
  return mat4Multiply(body, mat4RotationY((Math.min(90, Math.max(0, roll)) * Math.PI) / 180));
}

type Rgb = [number, number, number];

/**
 * The `uColor` a mesh whose palette IS its colour is drawn with.
 *
 * The shader multiplies the two, so a model that carries absolute colours (a
 * hydrant's red and its silver bonnet, a monster's hide and its plates) must be
 * handed white or every part would be multiplied by a tint chosen elsewhere.
 */
export const PALETTE_WHITE: Rgb = [1, 1, 1];

/** The colours the flat dot already used, so a car and its dot mean one thing. */
const SELF_RGB: Rgb = [56, 189, 248];
const OTHER_RGB: Rgb = [249, 115, 22];
const DEAD_RGB: Rgb = [100, 116, 139];

/** A player's colour as 0…1 floats, which is what `uniform3f` takes. */
export function vehicleColor(player: { self: boolean; alive: boolean }): Rgb {
  const source = player.alive ? (player.self ? SELF_RGB : OTHER_RGB) : DEAD_RGB;
  return source.map((channel) => channel / 255) as Rgb;
}

/**
 * The paints a road's traffic wears.
 *
 * Ordinary car colours on purpose: a red and a blue beside a column of greys is
 * what a street looks like, and orange and sky blue already mean SELF and
 * ANOTHER PLAYER — a traffic car must never wear either, or the page would be
 * saying a stranger is in the race.
 */
const TRAFFIC_RGB: Record<TrafficTone, Rgb> = {
  white: [241, 245, 249],
  silver: [176, 188, 202],
  // Slate and blue were the dark half of this palette, and at 0.4 of a light
  // they came out within a channel or two of the asphalt: a full-size frame
  // showed a slate car as a silhouette with only its windscreen visible
  // (2026-12-07). These still read as the dark cars of a street, and a body is
  // visible against the road it is parked on.
  slate: [112, 126, 142],
  red: [196, 48, 48],
  blue: [58, 101, 190],
};

/** A traffic car's paint as 0…1 floats, which is what `uniform3f` takes. */
export function trafficColor(tone: TrafficTone): Rgb {
  return TRAFFIC_RGB[tone].map((channel) => channel / 255) as Rgb;
}

/**
 * The roof bar a police car wears, in the same units as the car's own length.
 *
 * A LENS rather than a brick: a loft along the roof with a rounded section and
 * slightly domed ends, so the strobe slides across a cylinder the way a light
 * bar does instead of lighting one flat face at a time. It is still its own
 * mesh, because it has to strobe while the body stays one colour.
 */
const POLICE_LIGHT_PARTS = [
  {
    shape: 'loft' as const,
    axis: 'x' as const,
    segments: 10,
    // `cy` is height: at 0.405 the old bar was inside the roof (which rises to
    // 0.51), so the strobe only lit the paint around it. Sit it on the roof.
    rings: [
      { z: -0.2, rx: 0.052, ry: 0.03, cx: 0.03, cy: 0.545 },
      { z: -0.17, rx: 0.06, ry: 0.036, cx: 0.03, cy: 0.545 },
      { z: 0.17, rx: 0.06, ry: 0.036, cx: 0.03, cy: 0.545 },
      { z: 0.2, rx: 0.052, ry: 0.03, cx: 0.03, cy: 0.545 },
    ],
  },
];

export function policeLightMesh(): AircraftMesh {
  return detailedMesh(POLICE_LIGHT_PARTS, 0.01);
}

/** How long each colour holds before the other takes the bar. */
export const POLICE_STROBE_MS = 130;

/**
 * A cruiser's livery.
 *
 * Near-black rather than white: at fourteen pixels a white car is the white car
 * already in the traffic, and the whole point of the police is that they are not.
 */
const POLICE_RGB: Rgb = [64, 80, 112];

/** A police car's paint as 0…1 floats, which is what `uniform3f` takes. */
export function policeColor(): Rgb {
  return POLICE_RGB.map((channel) => channel / 255) as Rgb;
}

/**
 * What the roof bar is showing, red and blue alternating with a dim beat.
 *
 * Four phases rather than two, so the bar is dark between flashes: a bar that is
 * always one of two bright colours reads as a painted stripe, which is what the
 * first version looked like on a street at night.
 */
export function policeLightColor(nowMs: number): Rgb {
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  const phase = Math.floor(now / POLICE_STROBE_MS) % 4;
  const bright = phase === 0 ? [248, 113, 113] : phase === 2 ? [96, 165, 250] : null;
  const source = bright ?? (phase === 1 ? [127, 29, 29] : [30, 58, 138]);
  return source.map((channel) => channel / 255) as Rgb;
}

/**
 * Lambert shading under a fixed overhead light, with the model's own palette.
 *
 * `uVertexColor` is what separates the two kinds of mesh on this layer. A car
 * brings per-vertex colour (paint, glass, tyres) and is drawn at
 * `uColor * vColor`, so the player's paint tints a body that still has a
 * windscreen. Everything else — the roof bar, the turret, a hydrant, a ball —
 * has no palette and is drawn at `uColor` alone, which is why the uniform
 * exists rather than a second program.
 */
export const VEHICLE_VERTEX_SHADER = `
precision highp float;
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec3 aColor;
attribute float aShade;
uniform mat4 uMatrix;
uniform mat4 uModel;
varying vec3 vNormal;
varying vec3 vColor;
varying float vShade;
void main() {
  vec4 world = uModel * vec4(aPos, 1.0);
  vNormal = mat3(uModel) * aNormal;
  // The attribute is drawn NORMALISED (gl.UNSIGNED_BYTE), so it arrives 0…1.
  vColor = aColor;
  vShade = aShade;
  gl_Position = uMatrix * world;
}
`;

export const VEHICLE_FRAGMENT_SHADER = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vColor;
varying float vShade;
uniform vec3 uColor;
uniform vec3 uLight;
uniform float uUnlit;
uniform float uVertexColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 l = normalize(uLight);
  float lambert = max(dot(n, l), 0.0);
  // Sky above, road below: one Lambert term on a fixed light leaves every box
  // with no up or down, which is why a black car used to vanish into a road.
  //
  // There is deliberately no rim or specular term. Both need the vector to the
  // camera, and the camera is only recoverable in mercator units, where a
  // float32 step near 0.14 is about 0.4 m — at an inspection zoom that turned
  // the highlight into a patchwork across a 4.6 m car. A hemisphere and a
  // baked crease are a smaller vocabulary that stays correct at every scale.
  vec3 ambient = mix(vec3(0.34, 0.33, 0.31), vec3(0.52, 0.57, 0.64), 0.5 + 0.5 * n.z);
  // Baked occlusion: a crease where two parts meet is dark, and smooth-shaded
  // faces everywhere else. vShade is 1 when the mesh carried no AO at all.
  float ao = mix(0.55, 1.0, clamp(vShade, 0.0, 1.0));
  vec3 base = mix(uColor, uColor * vColor, uVertexColor);
  vec3 lit = base * ((ambient + vec3(0.48 * lambert)) * ao);
  gl_FragColor = vec4(mix(lit, base, uUnlit), 1.0);
}
`;
