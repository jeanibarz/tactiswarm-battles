/**
 * Hip and torso sway of an upright run while aiming, ahead or diagonally (DOM-free, no allocation per frame).
 * The numbers come from motion made with NVIDIA Kimodo: tools/blender/motion/run.py, recorded in tools/blender/sources.json.
 */

// Per move, nine channels: hip offset forward / up / right in metres, then yaw / pitch / roll of the hips and of the chest in
// radians, as frame() in ops_pose_ik.js reads them. Per channel: cosine and sine of one, two, three and four swings a cycle.
// Every channel averages zero over a cycle, so body height and aim stay where the game puts them.
// <made by run.py>
const SWAY = {
  run: [[0.0000, 0.0000, 0.0146, 0.0022, 0.0000, 0.0000, 0.0009, 0.0017], [0.0000, 0.0000, 0.0108, -0.0437, 0.0000, 0.0000, -0.0002, 0.0025], [0.0018, -0.0090, 0.0000, 0.0000, 0.0027, 0.0006, 0.0000, 0.0000], [0.0262, -0.0088, 0.0000, 0.0000, 0.0188, -0.0324, 0.0000, 0.0000], [0.0000, 0.0000, -0.0080, -0.0247, 0.0000, 0.0000, -0.0056, 0.0096], [-0.0113, 0.0200, 0.0000, 0.0000, -0.0573, 0.0326, 0.0000, 0.0000], [-0.0600, 0.1060, 0.0000, 0.0000, 0.0182, -0.0099, 0.0000, 0.0000], [0.0000, 0.0000, -0.0116, 0.0163, 0.0000, 0.0000, -0.0034, -0.0026], [0.0079, -0.0399, 0.0000, 0.0000, 0.0044, -0.0042, 0.0000, 0.0000]],
  diagonal: [[-0.0077, 0.0006, 0.0123, 0.0027, -0.0005, -0.0016, 0.0024, 0.0010], [-0.0008, -0.0020, 0.0166, -0.0458, 0.0005, 0.0033, 0.0015, 0.0036], [-0.0047, -0.0122, 0.0056, -0.0014, 0.0012, -0.0003, 0.0006, 0.0011], [-0.0056, 0.0351, 0.0185, -0.0080, 0.0308, -0.0290, 0.0103, 0.0128], [0.0093, -0.0129, 0.0006, -0.0348, 0.0005, -0.0035, -0.0030, 0.0089], [0.0108, 0.0046, 0.0085, -0.0127, -0.0625, 0.0289, -0.0023, -0.0011], [-0.0575, 0.1342, 0.0096, -0.0050, 0.0178, -0.0099, 0.0062, 0.0058], [-0.0012, 0.0053, -0.0122, 0.0114, -0.0010, 0.0022, -0.0046, -0.0026], [0.0036, -0.0451, 0.0105, 0.0064, 0.0086, -0.0048, 0.0003, 0.0011]],
};
// </made by run.py>

const CHANNELS = 9;
const STEPS = 64; // samples per cycle; the cycle starts when the left foot lands
const MIRROR = [1, 1, -1, -1, 1, -1, -1, 1, -1]; // moving to the left is moving to the right in a mirror, half a cycle later
const table = (rows) => {
  const out = new Float32Array((STEPS + 1) * CHANNELS);
  for (let n = 0; n <= STEPS; n++) {
    for (let c = 0; c < CHANNELS; c++) {
      for (let h = 0; h < 4; h++) {
        const a = ((h + 1) * n * 2 * Math.PI) / STEPS;
        out[n * CHANNELS + c] += rows[c][h * 2] * Math.cos(a) + rows[c][h * 2 + 1] * Math.sin(a);
      }
    }
  }
  return out;
};
const RUN = table(SWAY.run);
const DIAGONAL = table(SWAY.diagonal);

function add(out, from, phase, weight, left) {
  if (weight <= 0) return;
  const at = (left ? (phase + 0.5) % 1 : phase) * STEPS;
  const n = Math.min(STEPS - 1, Math.floor(at));
  const u = at - n;
  for (let c = 0; c < CHANNELS; c++) {
    const a = from[n * CHANNELS + c];
    out[c] += (a + (from[(n + 1) * CHANNELS + c] - a) * u) * weight * (left ? MIRROR[c] : 1);
  }
}

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const turned = (forward, right) => Math.atan2(Math.abs(right), forward) / (Math.PI / 4); // 0 ahead, 1 diagonal, 2 sideways, 4 back

/**
 * How much of the sway applies: none at a walk, all of it from 3 to 5 m/s, and none in sprints, sideways or backwards, where
 * the plain sine motion looked better. `forward` and `right` are the direction of travel against the aim.
 */
export function runWeight(speed, forward, right) {
  const t = clamp01((speed - 2.2) / 0.8);
  return t * t * (3 - 2 * t) * clamp01((6.5 - speed) / 1.5) * clamp01(2 - turned(forward, right));
}

/** Writes the nine channels into `out`. `phase` is the gait cycle (0 = left foot lands, 0.5 = right). */
export function runSway(phase, forward, right, out) {
  out.fill(0);
  const left = right < 0;
  const turn = turned(forward, right);
  const diagonal = Math.min(1, turn);
  add(out, RUN, phase, 1 - diagonal, left);
  add(out, DIAGONAL, phase, diagonal * clamp01((4 - turn) / 2), left); // gone straight back, where left meets right
  return out;
}
