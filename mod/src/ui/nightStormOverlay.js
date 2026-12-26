// A uniform burst of light reveals the live lawn in a single frame. Let
// the glare subside quickly, leaving time to read the board before it dims.
export function drawNightStorm(ctx, frame) {
  const { width, height } = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  if (!frame) return;
  ctx.save();
  if (frame.flash) {
    ctx.fillStyle = '#d6efff';
    ctx.globalAlpha = .09 + .57 * Math.exp(-frame.progress * 15);
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = Math.max(0, (frame.progress - .8) / .2) ** 2;
  }
  if (!frame.flash || ctx.globalAlpha > 0) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();
}

export function showNightStorm(layer, canvas, rects, frame) {
  // gridRects includes two off-board spawn columns. Keep both darkness and
  // glare inside the playable cells, clear of the seed bank and native tools.
  const firstCellRect = rects?.[0]?.[0], lastCellRect = rects?.[4]?.[8];
  const width = lastCellRect?.right - firstCellRect?.left;
  const height = lastCellRect?.bottom - firstCellRect?.top;
  if (!frame || !(width > 0 && height > 0)) {
    canvas?.remove();
    return null;
  }
  if (!canvas) {
    canvas = document.createElement('canvas');
    // The color is identical across the field. Scale a single pixel in CSS.
    canvas.width = canvas.height = 1;
    canvas.setAttribute('aria-hidden', 'true');
    layer.appendChild(canvas);
  }
  canvas.style.cssText = `position:fixed;pointer-events:none;left:${firstCellRect.left}px;top:${firstCellRect.top}px;width:${width}px;height:${height}px`;
  drawNightStorm(canvas.getContext('2d'), frame);
  return canvas;
}
