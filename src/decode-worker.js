import { meshyToGlb, isMeshyFile } from './decrypt.js';
import { decompressGlb } from './decompress.js';
import { dequantizeGlb } from './dequantize.js';
import { MeshoptDecoder } from 'https://unpkg.com/three@0.169.0/examples/jsm/libs/meshopt_decoder.module.js';
// .meshy → GLB, then meshopt streams → plain buffers, then quantized integers →
// standard float geometry. A plain GLB passes through byte-for-byte.
self.onmessage = async ({ data }) => {
  try {
    const wrapped = isMeshyFile(data.buffer), glb = await meshyToGlb(data.buffer);
    let result = glb, plain = true;
    try { result = await decompressGlb(glb, MeshoptDecoder); }
    catch (error) { if (wrapped) throw error; plain = false; }
    // An unusual layout keeps the still-valid GLB from the previous step.
    if (plain) try { result = dequantizeGlb(result); } catch { /* keep the decompressed GLB */ }
    self.postMessage({ result }, [result]);
  } catch (error) { self.postMessage({ error: error.message }); }
};
