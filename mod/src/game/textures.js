// PNG textures shipped in the mod (mod/assets/…), read through GP-Next's pack file reader and decoded
// with createImageBitmap (no blob: URL, which the game's CSP might refuse). Results are canvases, which
// both cc.ImageAsset and the DOM accept.

export const BRAIN_TEXTURE = 'assets/common/brain.png';
const cache = new Map();

async function decode(bytes) {
  const blob = new Blob([bytes], { type: 'image/png' });
  let source;
  if (typeof createImageBitmap === 'function') source = await createImageBitmap(blob);
  else {
    const url = URL.createObjectURL(blob);
    try {
      source = await new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => fail(new Error('decode failed')); i.src = url; });
    } finally { URL.revokeObjectURL(url); }
  }
  const c = document.createElement('canvas');
  c.width = source.width;
  c.height = source.height;
  c.getContext('2d').drawImage(source, 0, 0);
  source.close?.();
  return c;
}

export function loadTexture(ctx, path) {
  if (!path) return Promise.resolve(null);
  if (!cache.has(path)) {
    const p = (async () => {
      const bytes = await ctx.files.own().readBytes(path);
      if (!bytes) throw new Error('missing ' + path);
      return decode(bytes);
    })();
    p.catch(() => cache.delete(path));
    cache.set(path, p);
  }
  return cache.get(path);
}

// A square canvas with the texture centred (slot and icon sprites are square).
export function squared(source, size = 256) {
  if (!source) return null;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const k = Math.min(size / source.width, size / source.height);
  const w = source.width * k, h = source.height * k;
  c.getContext('2d').drawImage(source, (size - w) / 2, (size - h) / 2, w, h);
  return c;
}

// { brain, resource, items: { [itemId]: canvas } } — missing files are logged and left out.
export async function loadWorldTextures(ctx, world, log = () => {}) {
  const get = async path => {
    try { return await loadTexture(ctx, path); }
    catch (e) { log('texture ' + path + ': ' + e.message); return null; }
  };
  const out = { brain: await get(BRAIN_TEXTURE), resource: await get(world.resource?.texture), items: {} };
  for (const item of world.items || []) {
    if (item.texture) { const t = await get(item.texture); if (t) out.items[item.id] = t; }
  }
  return out;
}
