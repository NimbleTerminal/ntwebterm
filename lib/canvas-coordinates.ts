export interface CanvasOffset {
  left: number;
  top: number;
  scaleX?: number;
  scaleY?: number;
}

/** Renderers set the canvas size in CSS pixels. The bounding rect includes
 * ancestor transforms, while the backing store also includes devicePixelRatio. */
export function canvasGeometry(canvas: HTMLCanvasElement) {
  const rect = canvas.getBoundingClientRect();
  const width = Number.parseFloat(canvas.style.width) || canvas.clientWidth;
  const height = Number.parseFloat(canvas.style.height) || canvas.clientHeight;
  return {
    left: rect.left,
    top: rect.top,
    height: height || rect.height,
    scaleX: width && rect.width ? rect.width / width : 1,
    scaleY: height && rect.height ? rect.height / height : 1,
  };
}

export function canvasPoint(offset: CanvasOffset, clientX: number, clientY: number) {
  return {
    x: (clientX - offset.left) / (offset.scaleX ?? 1),
    y: (clientY - offset.top) / (offset.scaleY ?? 1),
  };
}
