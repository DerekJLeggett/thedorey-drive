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
import type { AircraftMesh, Mat4 } from '../world-view/aircraft-model';
import {
  aircraftMesh,
  aircraftModelMatrix,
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
 * patch is a pixel and the simple tier has nothing to ground.
 */
const SHADOW_PARTS = {
  positions: [-0.42, -0.56, 0.012, 0.42, -0.56, 0.012, 0.42, 0.56, 0.012, -0.42, 0.56, 0.012],
  normal: [0, 0, 1],
  colour: [14, 16, 20],
};

/** The baked saloon plus the blob under it, as one buffer set. */
function withBlobShadow(baked: VehicleMesh): VehicleMesh {
  const base = baked.positions.length / 3;
  const positions = new Float32Array(baked.positions.length + SHADOW_PARTS.positions.length);
  positions.set(baked.positions, 0);
  positions.set(SHADOW_PARTS.positions, baked.positions.length);
  const normals = new Float32Array(baked.normals.length + 12);
  normals.set(baked.normals, 0);
  for (let corner = 0; corner < 4; corner += 1) {
    normals.set(SHADOW_PARTS.normal, baked.normals.length + corner * 3);
  }
  const colours = new Uint8Array(baked.colours.length + 12);
  colours.set(baked.colours, 0);
  for (let corner = 0; corner < 4; corner += 1) {
    colours.set(SHADOW_PARTS.colour, baked.colours.length + corner * 3);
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
    // The bake packs normals as signed bytes, which is more precision than a
    // Lambert term at this size can show. They are widened once here so every
    // mesh on this layer feeds `aNormal` as FLOAT and the component has one
    // binding path instead of two.
    normals: Float32Array.from(baked.normals, (value) => value / 127),
    // The palette arrives as 0…255 floats (the bake writes float arrays), and
    // the attribute is drawn as NORMALISED UNSIGNED_BYTE: one byte a channel is
    // all a Lambert shade at fourteen pixels can show, and it is a quarter of
    // the buffer.
    colours: Uint8Array.from(baked.colours, (value) =>
      Math.max(0, Math.min(255, Math.round(value))),
    ),
    indices: baked.indices,
  });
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
  const mesh = aircraftMesh(parts);
  // `aircraftMesh` emits six faces of four vertices per box, in part order.
  const colours = new Uint8Array(SIMPLE_PARTS.length * 24 * 3);
  SIMPLE_PARTS.forEach((part, index) => {
    for (let vertex = 0; vertex < 24; vertex += 1) {
      colours.set(part.rgb, (index * 24 + vertex) * 3);
    }
  });
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    colours,
    indices: mesh.indices,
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

/** The flier's mesh: the same four-box aeroplane the world page draws. */
export function planeMesh(): AircraftMesh {
  return aircraftMesh();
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
  silver: [148, 163, 184],
  slate: [71, 85, 105],
  red: [185, 28, 28],
  blue: [30, 64, 175],
};

/** A traffic car's paint as 0…1 floats, which is what `uniform3f` takes. */
export function trafficColor(tone: TrafficTone): Rgb {
  return TRAFFIC_RGB[tone].map((channel) => channel / 255) as Rgb;
}

/**
 * The roof bar a police car wears, in the same units as the car's own length.
 *
 * One box across the cabin roof: at this size it is the only part that reads,
 * and it is drawn as its own mesh so it can strobe red and blue while the body
 * stays one colour.
 */
const POLICE_LIGHT_PARTS: readonly BoxPart[] = [
  { center: [0, 0.06, 0.405], size: [0.36, 0.13, 0.06] },
];

export function policeLightMesh(): AircraftMesh {
  return aircraftMesh(POLICE_LIGHT_PARTS);
}

/** How long each colour holds before the other takes the bar. */
export const POLICE_STROBE_MS = 130;

/**
 * A cruiser's livery.
 *
 * Near-black rather than white: at fourteen pixels a white car is the white car
 * already in the traffic, and the whole point of the police is that they are not.
 */
const POLICE_RGB: Rgb = [15, 23, 42];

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
uniform mat4 uMatrix;
uniform mat4 uModel;
varying vec3 vNormal;
varying vec3 vColor;
void main() {
  vNormal = mat3(uModel) * aNormal;
  // The attribute is drawn NORMALISED (gl.UNSIGNED_BYTE), so it arrives 0…1.
  vColor = aColor;
  gl_Position = uMatrix * uModel * vec4(aPos, 1.0);
}
`;

export const VEHICLE_FRAGMENT_SHADER = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vColor;
uniform vec3 uColor;
uniform vec3 uLight;
uniform float uUnlit;
uniform float uVertexColor;
void main() {
  float lambert = max(dot(normalize(vNormal), normalize(uLight)), 0.0);
  // A car is a shaded box, because that is what makes it read as a body. Paint
  // is not: a shot is drawn at its own colour on every face (uUnlit = 1), so an
  // orange ball cannot turn into a brown one on the faces away from the light.
  float lit = 0.42 + 0.58 * lambert;
  vec3 base = mix(uColor, uColor * vColor, uVertexColor);
  gl_FragColor = vec4(base * mix(lit, 1.0, uUnlit), 1.0);
}
`;
