// Models the shapes it is sent the keys of, one message per finished shape. See modelInWorkers() in ops_shapes.js.
import { packShape } from './ops_shapes.js?v=1';

globalThis.onmessage = ({ data: keys }) => {
  const sent = new Map();
  for (const key of keys) globalThis.postMessage(packShape(key, sent));
  globalThis.postMessage({ done: true });
};
