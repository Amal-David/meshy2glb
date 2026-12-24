import { MeshoptEncoder } from './vendor/meshoptimizer/meshopt_encoder.js';
import { compactGlb } from './compact.js';

// Smaller of the original and a re-encoded copy no larger than `limit` pixels a side.
async function shrink(bytes, mimeType, limit) {
  if (!/^image\/(png|jpeg)$/.test(mimeType)) return { bytes, mimeType };
  const image = await createImageBitmap(new Blob([bytes], { type: mimeType }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const scale = Math.min(1, limit / Math.max(image.width, image.height)), width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  const canvas = new OffscreenCanvas(width, height), context = canvas.getContext('2d', { willReadFrequently: true }); context.imageSmoothingQuality = 'high'; context.drawImage(image, 0, 0, width, height); image.close();
  const { data } = context.getImageData(0, 0, width, height); let least = 255; for (let i = 3; i < data.length; i += 4) if (data[i] < least) least = data[i];
  // A canvas loses the color under transparent pixels, which can still show at the edge of a cutout.
  if (least < 8) return { bytes, mimeType };
  const blob = await canvas.convertToBlob(least === 255 ? { type: 'image/jpeg', quality: 0.9 } : { type: 'image/png' });
  return scale === 1 && blob.size >= bytes.length ? { bytes, mimeType } : { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type };
}
self.onmessage = async ({ data }) => {
  try {
    const result = await compactGlb(data.buffer, { encoder: MeshoptEncoder, geometry: data.geometry, shrinkImage: data.maxTexture ? (bytes, mimeType) => shrink(bytes, mimeType, data.maxTexture) : null });
    self.postMessage({ result }, [result]);
  } catch (error) { self.postMessage({ error: error.message }); }
};
