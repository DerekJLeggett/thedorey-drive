/**
 * The 3D half of the aircraft layer: a low-poly aeroplane, and the matrix
 * arithmetic that puts it at a reported position.
 *
 * This lives outside the component because jsdom has no WebGL. The mesh, the
 * matrices, the span and the colour are pure data a unit test can check, while
 * the component owns the GL program, the buffers and the animation clock.
 *
 * Coordinates follow MapLibre's own mercator space — x east, y SOUTH, z up, all
 * in world units — which is why the model is built pointing NORTH (-y): a
 * heading of 0° then needs no rotation at all, and +90° is the rotation that
 * turns -y into +x, i.e. east. Read `MercatorCoordinate`'s own conventions and
 * this matches them without importing maplibre into a test that cannot run it.
 */

export const AIRCRAFT_MODEL_LAYER_ID = 'adsb-aircraft-model';

/** Metres per world unit: 1 unit is the whole map's width, i.e. the equator. */
const EARTH_CIRCUMFERENCE_M = 40075016.686;

/** Mercator's own latitude limit (`atan(sinh(π))`), where y reaches 0 and 1. */
const MAX_MERCATOR_LAT = 85.05112878;

/**
 * The aeroplane, in units of its own wingspan (1.0 across x), nose at -y.
 *
 * Four boxes on purpose: a fuselage, a wing, a tailplane and a fin. A sphere or
 * a detailed model would be hundreds of times the vertices for a shape that is
 * a few dozen pixels wide at every zoom this page is used at.
 */
interface BoxPart {
  center: readonly [number, number, number];
  size: readonly [number, number, number];
}

const AIRPLANE_PARTS: readonly BoxPart[] = [
  // Fuselage: 1.0 long along the flight axis, a little taller than it is wide.
  { center: [0, 0, 0], size: [0.16, 1.0, 0.18] },
  // Main wings, swept nowhere (a box) and thin.
  { center: [0, -0.02, 0.02], size: [1.0, 0.22, 0.03] },
  // Tailplane.
  { center: [0, 0.42, 0.03], size: [0.38, 0.12, 0.025] },
  // Fin, standing up from the tail.
  { center: [0, 0.44, 0.14], size: [0.03, 0.14, 0.24] },
];

export interface AircraftMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
}

/**
 * One flat-shaded box per part, unwelded.
 *
 * Unwelded is deliberate: every face owns its four vertices, so each face's
 * normal is its own and the Lambert shading has hard edges — which is what makes
 * a four-box aeroplane read as an aeroplane instead of a grey blob.
 */
export function aircraftMesh(parts: readonly BoxPart[] = AIRPLANE_PARTS): AircraftMesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const part of parts) {
    const [cx, cy, cz] = part.center;
    const hx = part.size[0] / 2;
    const hy = part.size[1] / 2;
    const hz = part.size[2] / 2;
    const faces: { normal: [number, number, number]; corners: [number, number, number][] }[] = [
      {
        normal: [0, 0, 1],
        corners: [
          [-hx, -hy, hz],
          [hx, -hy, hz],
          [hx, hy, hz],
          [-hx, hy, hz],
        ],
      },
      {
        normal: [0, 0, -1],
        corners: [
          [-hx, hy, -hz],
          [hx, hy, -hz],
          [hx, -hy, -hz],
          [-hx, -hy, -hz],
        ],
      },
      {
        normal: [0, -1, 0],
        corners: [
          [-hx, -hy, -hz],
          [hx, -hy, -hz],
          [hx, -hy, hz],
          [-hx, -hy, hz],
        ],
      },
      {
        normal: [0, 1, 0],
        corners: [
          [-hx, hy, hz],
          [hx, hy, hz],
          [hx, hy, -hz],
          [-hx, hy, -hz],
        ],
      },
      {
        normal: [1, 0, 0],
        corners: [
          [hx, -hy, -hz],
          [hx, hy, -hz],
          [hx, hy, hz],
          [hx, -hy, hz],
        ],
      },
      {
        normal: [-1, 0, 0],
        corners: [
          [-hx, hy, -hz],
          [-hx, -hy, -hz],
          [-hx, -hy, hz],
          [-hx, hy, hz],
        ],
      },
    ];
    for (const face of faces) {
      const base = positions.length / 3;
      for (const corner of face.corners) {
        positions.push(cx + corner[0], cy + corner[1], cz + corner[2]);
        normals.push(face.normal[0], face.normal[1], face.normal[2]);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint16Array(indices),
  };
}

/** A column-major 4x4, which is what WebGL's `uniformMatrix4fv` reads. */
export type Mat4 = Float32Array;

export function mat4Identity(): Mat4 {
  const out = new Float32Array(16);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

/** `a * b`, in column-major order: element (row, col) is `m[col * 4 + row]`. */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let step = 0; step < 4; step += 1) {
        sum += a[step * 4 + row] * b[col * 4 + step];
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

export function mat4Translation(x: number, y: number, z: number): Mat4 {
  const out = mat4Identity();
  out[12] = x;
  out[13] = y;
  out[14] = z;
  return out;
}

/** One scale for all three axes: a squashed aircraft is a wrong aircraft. */
export function mat4Scale(scale: number): Mat4 {
  const out = mat4Identity();
  out[0] = scale;
  out[5] = scale;
  out[10] = scale;
  return out;
}

/**
 * Roll about the forward axis, for a model whose nose is at -y.
 *
 * The car model's own long axis is y, so this is what lays a wreck over: 90°
 * puts its roof where its flank was. Applied in the model's own space, on the
 * right of the placement, so a wrecked car rolls relative to itself.
 */
export function mat4RotationY(radians: number): Mat4 {
  const out = mat4Identity();
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  out[0] = cos;
  out[2] = -sin;
  out[8] = sin;
  out[10] = cos;
  return out;
}

/**
 * Pitch about the model's lateral axis: positive lifts the nose.
 *
 * For a model whose forward axis is +y and whose up is +z, a positive rotation
 * about x takes +y toward +z, which is a nose-up attitude.
 */
export function mat4RotationX(radians: number): Mat4 {
  const out = mat4Identity();
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  out[5] = cos;
  out[6] = sin;
  out[9] = -sin;
  out[10] = cos;
  return out;
}

/**
 * Heading about the up axis. Positive is clockwise from above, which is how a
 * track is reported: 0° keeps the nose at -y (north) and 90° points it at +x
 * (east).
 */
export function mat4RotationZ(radians: number): Mat4 {
  const out = mat4Identity();
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  out[0] = cos;
  out[1] = sin;
  out[4] = -sin;
  out[5] = cos;
  return out;
}

/** Longitude to mercator x, in [0, 1]. */
export function mercatorX(lon: number): number {
  return (lon + 180) / 360;
}

/** Latitude to mercator y, in [0, 1] and growing SOUTH (MapLibre's own order). */
export function mercatorY(lat: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const radians = (clamped * Math.PI) / 180;
  return (
    (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + radians / 2))) / 360
  );
}

/**
 * Mercator units per metre at a latitude, i.e. `MercatorCoordinate`'s
 * `meterInMercatorCoordinateUnits()` written out: mercator stretches by
 * `1 / cos(lat)`, so a metre is FEWER units the further from the equator.
 */
export function mercatorUnitsPerMetre(lat: number): number {
  const cos = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  return 1 / (EARTH_CIRCUMFERENCE_M * cos);
}

export interface AircraftPlacement {
  lat: number;
  lon: number;
  /** Metres above the ground; 0 for an aircraft on the ground. */
  altitudeMetres: number;
  /** Degrees clockwise from north. */
  headingDeg: number;
  /** The model's own wingspan in metres, which is what `aircraftSpanMetres` prices. */
  spanMetres: number;
  /**
   * Nose attitude in degrees: positive lifts the nose.
   *
   * A flier's altitude used to be the only thing that changed, so a plane
   * climbed like a lift — level deck, rising. This is the attitude that makes a
   * climb read as a climb even when the model is a rectangle on a blue sky.
   */
  pitchDeg?: number;
  /** Bank in degrees: positive is a right bank (the right wing goes down). */
  rollDeg?: number;
}

/**
 * Where one aircraft's model goes: translate to its mercator position (z
 * included), turn it to its track, then size it.
 *
 * `T * R * S`, in that order, because the scale is about the model's own origin
 * — scaling before the translation would also scale the position.
 */
export function aircraftModelMatrix(placement: AircraftPlacement): Mat4 {
  const units = mercatorUnitsPerMetre(placement.lat);
  const scale = Math.max(0.01, placement.spanMetres) * units;
  const pitch = ((placement.pitchDeg ?? 0) * Math.PI) / 180;
  // Bank is NEGATED: a positive roll about the model's forward axis lifts the
  // right wing, and a right bank is the other one down.
  const bank = (-(placement.rollDeg ?? 0) * Math.PI) / 180;
  let body = mat4Multiply(mat4RotationY(bank), mat4RotationX(pitch));
  return mat4Multiply(
    mat4Multiply(
      mat4Multiply(
        mat4Translation(
          mercatorX(placement.lon),
          mercatorY(placement.lat),
          Math.max(0, placement.altitudeMetres) * units,
        ),
        mat4RotationZ((placement.headingDeg * Math.PI) / 180),
      ),
      body,
    ),
    mat4Scale(scale),
  );
}

/** How wide a model is drawn, in metres: a roughly constant size on screen. */
export const AIRPLANE_PIXELS = 26;const MIN_SPAN_METRES = 90;
const MAX_SPAN_METRES = 60000;

/**
 * A wingspan that reads at a glance at every zoom: ~26 px, so a plane is a plane
 * whether the map is a continent wide or a runway. Bounded in metres so a
 * zoomed-out model is not half a state and a zoomed-in one is not a speck — at
 * zoom 16 the honest 62 m would be below the floor, so 90 m is what is drawn.
 */
export function aircraftSpanMetres(zoom: number): number {
  const safe = Number.isFinite(zoom) ? Math.max(2, Math.min(16, zoom)) : 12;
  const metresPerPixel = 156543.03392 / 2 ** safe;
  return Math.max(
    MIN_SPAN_METRES,
    Math.min(MAX_SPAN_METRES, AIRPLANE_PIXELS * metresPerPixel),
  );
}

type Rgb = [number, number, number];

/** The same palette the flat dot uses, so a model's colour means one thing. */
const ALTITUDE_STOPS: readonly { feet: number; rgb: Rgb }[] = [
  { feet: 0, rgb: [56, 189, 248] },
  { feet: 10000, rgb: [34, 211, 238] },
  { feet: 25000, rgb: [163, 230, 53] },
  { feet: 40000, rgb: [249, 115, 22] },
];

const GROUND_RGB: Rgb = [148, 163, 184];

/** Altitude colour as 0…1 floats, which is what `uniform3f` takes. */
export function aircraftColor(craft: {
  altitudeFt: number | null;
  ground: boolean;
}): Rgb {
  if (craft.ground) {
    return GROUND_RGB.map((channel) => channel / 255) as Rgb;
  }
  const feet = Math.max(0, craft.altitudeFt ?? 0);
  let lower = ALTITUDE_STOPS[0];
  let upper = ALTITUDE_STOPS[ALTITUDE_STOPS.length - 1];
  for (let index = 1; index < ALTITUDE_STOPS.length; index += 1) {
    if (feet <= ALTITUDE_STOPS[index].feet) {
      lower = ALTITUDE_STOPS[index - 1];
      upper = ALTITUDE_STOPS[index];
      break;
    }
  }
  const span = upper.feet - lower.feet;
  const t = span > 0 ? Math.min(1, Math.max(0, (feet - lower.feet) / span)) : 0;
  return [0, 1, 2].map(
    (channel) => (lower.rgb[channel] + (upper.rgb[channel] - lower.rgb[channel]) * t) / 255,
  ) as Rgb;
}

/**
 * Lambert shading with a fixed overhead light. A model whose faces all read the
 * same tone is a silhouette; this is what gives the wing a top and a bottom.
 */
export const AIRCRAFT_VERTEX_SHADER = `
precision highp float;
attribute vec3 aPos;
attribute vec3 aNormal;
uniform mat4 uMatrix;
uniform mat4 uModel;
varying vec3 vNormal;
void main() {
  vNormal = mat3(uModel) * aNormal;
  gl_Position = uMatrix * uModel * vec4(aPos, 1.0);
}
`;

export const AIRCRAFT_FRAGMENT_SHADER = `
precision mediump float;
varying vec3 vNormal;
uniform vec3 uColor;
uniform vec3 uLight;
void main() {
  float lambert = max(dot(normalize(vNormal), normalize(uLight)), 0.0);
  gl_FragColor = vec4(uColor * (0.42 + 0.58 * lambert), 1.0);
}
`;

/**
 * The renderer's own name, when the driver will say it.
 *
 * `RENDERER` on its own is "WebKit WebGL" or "Mozilla" on every box; the
 * debug extension's unmasked string is the one that names the GPU. A driver
 * that refuses both is `null`, which is "cannot say", never "software".
 */
export function rendererName(
  gl: WebGLRenderingContext | WebGL2RenderingContext | null,
): string | null {
  if (!gl) return null;
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const raw = info
      ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Whether this name is a CPU rasteriser rather than a GPU.
 *
 * Measured on the bench (2026-12-01, Chromium under xvfb, SwiftShader): the
 * world page renders 50 fps idle with the stills up and **1 fps** once the
 * eleven 3D models are in the scene — ~1 s of CPU work per frame, because every
 * plane is a shaded, depth-tested surface in software. The dots and labels are
 * cheap on the same renderer, so a box with no GPU keeps the flat sky and a GPU
 * gets the models; nothing is lost but the third dimension.
 */
export function isSoftwareRenderer(name: string | null): boolean {
  const text = (name ?? '').toLowerCase();
  if (!text) return false;
  return [
    'swiftshader',
    'llvmpipe',
    'softpipe',
    'software rasterizer',
    'software rendering',
    'microsoft basic render',
  ].some((needle) => text.includes(needle));
}
