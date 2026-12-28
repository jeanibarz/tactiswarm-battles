// Soldier, weapon and shield shapes, each named by a key that says everything its modelling depends on. A shape can
// therefore be modelled here or in a worker (shape_worker.js), which is how a first visit spends its loading time on
// several processor cores instead of one.
import * as THREE from '../vendor/three.module.min.js';
import { buildBodyGeometry, buildVisorGeometry, handsFor } from './ops_gear.js?v=11';
import { releaseHeadgear } from './ops_headgear.js?v=4';
import {
  buildWeaponGeometry, buildAkBoltHandleGeometry, buildPistolSlideGeometry, buildPumpForendGeometry, buildMagGeometry,
  buildPoppedHelmetGeometry, buildShieldChassisGeometry,
} from './ops_weapons.js?v=11';

// Finished shapes stay in memory for the life of the page: a second viewer (or one restarted after a lost WebGL
// context) shares their vertex data instead of modelling every soldier again.
const MODELLED = new Map();
export const isModelled = (key) => MODELLED.has(key);

/** The shape named `key`, modelled now unless it already was. */
export function shapeOf(key) {
  if (!MODELLED.has(key)) MODELLED.set(key, model(key));
  return MODELLED.get(key);
}

function model(key) {
  const [kind, ...a] = key.split('|');
  const n = (i) => Number(a[i]);
  const on = (i) => a[i] === 'true';
  if (kind === 'body') { // team | role | helmet | shield on the back | left and right hand | shadows
    const whole = `whole|${a.slice(0, 4).join('|')}|${a[5]}`;
    const [left, right] = (a[4] || 'gun gun').split(' ');
    return handsFor(shapeOf(whole), left, right);
  }
  if (kind === 'whole') { // team | role | helmet | shield on the back | shadows
    const g = buildBodyGeometry(n(0), n(1), a[2] === '1', a[3] === '1', !on(4), true);
    const other = `whole|${a[0]}|${a[1]}|${a[2]}|${a[3] === '1' ? 0 : 1}|${a[4]}`;
    if (n(1) === 0 && MODELLED.has(other)) releaseHeadgear(n(0), n(1), a[2] === '1', !on(4));
    return g;
  }
  if (kind === 'visor') return buildVisorGeometry(n(0), n(1), a[2] === '1'); // null: this face shows no glass
  if (kind === 'held') return buildWeaponGeometry(n(1), n(0), n(1) > 3, !(n(1) === 1 && n(0) === 0), n(1) !== 3, on(2));
  if (kind === 'pump') return buildPumpForendGeometry(n(0), on(1));
  if (kind === 'mag') return buildMagGeometry(n(1), n(0), on(2));
  if (kind === 'bolt') return buildAkBoltHandleGeometry(on(0));
  if (kind === 'slide') return buildPistolSlideGeometry(n(0), on(1));
  if (kind === 'dropped') return n(1) === 4 ? buildWeaponGeometry(4, n(0)) : buildWeaponGeometry(n(1), n(0), true, true, true, on(2));
  if (kind === 'helmet') return buildPoppedHelmetGeometry(n(0), n(1), !on(2));
  if (kind === 'shield') return buildShieldChassisGeometry(n(0), !on(1));
  throw new Error(`unknown shape ${key}`);
}

/** Put the vertex data of shape `key` into the geometry `g`. */
export function fillShape(g, key) {
  const src = shapeOf(key);
  if (!src) return null;
  g.setIndex(src.index);
  for (const name of Object.keys(src.attributes)) g.setAttribute(name, src.attributes[name]);
  if (src.boundingSphere) g.boundingSphere = src.boundingSphere.clone();
  return g;
}

/** Plain data for postMessage. `sent` numbers the arrays, so one that several shapes share crosses, and is stored, once. */
export function packShape(key, sent) {
  const g = shapeOf(key);
  const pack = (attr) => {
    if (sent.has(attr)) return { id: sent.get(attr) };
    sent.set(attr, sent.size);
    return { id: sent.get(attr), array: attr.array, itemSize: attr.itemSize, normalized: attr.normalized };
  };
  const s = g.boundingSphere;
  return {
    key,
    index: g.index && pack(g.index),
    attributes: Object.entries(g.attributes).map(([name, attr]) => [name, pack(attr)]),
    sphere: s && [s.center.x, s.center.y, s.center.z, s.radius],
  };
}

export function unpackShape(msg, received) {
  const unpack = (d) => {
    if (d.array) received.set(d.id, new THREE.BufferAttribute(d.array, d.itemSize, d.normalized));
    return received.get(d.id);
  };
  const g = new THREE.BufferGeometry();
  if (msg.index) g.setIndex(unpack(msg.index));
  for (const [name, d] of msg.attributes) g.setAttribute(name, unpack(d));
  if (msg.sphere) g.boundingSphere = new THREE.Sphere(new THREE.Vector3(...msg.sphere), msg.sphere[3]);
  if (!MODELLED.has(msg.key)) MODELLED.set(msg.key, g);
}

/**
 * Have `lists` (arrays of keys) modelled, each by a worker of its own. `pending` holds the keys still to come; a worker
 * that cannot start, fails or goes silent gives its keys up, and the caller models them itself.
 */
export function modelInWorkers(lists) {
  const pending = new Set();
  const workers = [];
  for (const list of lists) {
    const keys = list.filter((k) => !MODELLED.has(k));
    if (keys.length === 0 || typeof Worker !== 'function') continue;
    let worker = null;
    let silence = null;
    const received = new Map();
    const stop = () => {
      clearTimeout(silence);
      if (worker) worker.terminate();
      keys.forEach((k) => pending.delete(k));
    };
    const listen = () => {
      clearTimeout(silence);
      silence = setTimeout(stop, 6000);
    };
    try {
      worker = new Worker(new URL('./shape_worker.js?v=3', import.meta.url), { type: 'module' });
    } catch (_) {
      continue;
    }
    keys.forEach((k) => pending.add(k));
    worker.onerror = stop;
    worker.onmessage = ({ data }) => {
      if (data.done) { stop(); return; }
      unpackShape(data, received);
      pending.delete(data.key);
      listen();
    };
    listen();
    worker.postMessage(keys);
    workers.push(stop);
  }
  return { pending, stop: () => workers.forEach((f) => f()) };
}
