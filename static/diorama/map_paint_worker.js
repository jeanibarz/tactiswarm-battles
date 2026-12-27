// Paints one of a map's pictures away from the page. See preparePictures() in map_paint.js.
import { paintPicture } from './map_paint.js?v=1';

// The painting code asks the page for its scratch canvases. They are kept in ordinary memory: on the graphics card, the
// painting would hold up the shaders that the match is waiting for.
globalThis.document = { createElement: () => new OffscreenCanvas(1, 1) };
const { getContext } = OffscreenCanvas.prototype;
OffscreenCanvas.prototype.getContext = function getMemoryContext(type, options) {
  return getContext.call(this, type, { ...options, willReadFrequently: true });
};

globalThis.onmessage = async ({ data }) => {
  let picture = null; // null has the page paint it
  try {
    picture = await paintPicture(data);
  } finally {
    globalThis.postMessage(picture, picture ? [picture] : []);
  }
};
