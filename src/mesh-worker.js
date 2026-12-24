import { checkMesh } from './mesh-check.js';
self.onmessage = ({ data }) => {
  try {
    const result = checkMesh(data);
    self.postMessage({ result }, [result.badEdges.buffer, result.looseFaces.buffer]);
  } catch (error) { self.postMessage({ error: error.message }); }
};
