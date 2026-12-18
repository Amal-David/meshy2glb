import { paintSurface } from './surface.js';
import { unpackPaintInput, packPaintResult } from './paint-pack.js';
self.onmessage = ({ data }) => {
  try {
    const result = packPaintResult(paintSurface(unpackPaintInput(data), data.materials, data.options));
    self.postMessage({ result }, [result.positions.buffer, result.faceGroups.buffer, result.labels.buffer]);
  } catch (error) { self.postMessage({ error: error.message }); }
};
