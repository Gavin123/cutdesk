export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface MaskStroke {
  mode: 'brush' | 'eraser';
  /** 画笔直径相对于显示宽度的比例，确保窗口缩放与导出高分辨率遮罩几何一致 */
  diameterRatio: number;
  points: NormalizedPoint[];
}

export function drawMaskStroke(ctx: CanvasRenderingContext2D, stroke: MaskStroke, w: number, h: number): void {
  const pts = stroke.points;
  if (pts.length === 0) return;
  const lineWidth = Math.max(2, stroke.diameterRatio * w);
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0]!.x * w, pts[0]!.y * h, lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x * w, pts[0]!.y * h);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i]!.x * w, pts[i]!.y * h);
  }
  ctx.stroke();
}

/** 将笔画渲染到前端预览叠加画布（紫红高亮 + 橡皮透明擦除） */
export function renderMaskOverlay(
  canvas: HTMLCanvasElement,
  strokes: readonly MaskStroke[],
  visible: boolean,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!visible) return;
  for (const stroke of strokes) {
    ctx.save();
    if (stroke.mode === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = '#000000';
      ctx.fillStyle = '#000000';
    } else {
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = '#d946ef';
      ctx.fillStyle = '#d946ef';
    }
    drawMaskStroke(ctx, stroke, canvas.width, canvas.height);
    ctx.restore();
  }
}

/** 离屏重绘纯黑打底 + 纯白遮罩并导出 PNG Data URI（最长边 <= 1536px），全黑无笔迹返回 null */
export function exportBinaryMaskPng(
  strokes: readonly MaskStroke[],
  naturalWidth: number,
  naturalHeight: number,
): string | null {
  if (naturalWidth <= 0 || naturalHeight <= 0 || strokes.length === 0) return null;
  const ratio = Math.min(1, 1536 / Math.max(naturalWidth, naturalHeight));
  const outW = Math.max(1, Math.round(naturalWidth * ratio));
  const outH = Math.max(1, Math.round(naturalHeight * ratio));

  const offscreen = document.createElement('canvas');
  offscreen.width = outW;
  offscreen.height = outH;
  const ctx = offscreen.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, outW, outH);
  for (const stroke of strokes) {
    const color = stroke.mode === 'eraser' ? '#000000' : '#FFFFFF';
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    drawMaskStroke(ctx, stroke, outW, outH);
  }

  const pixels = ctx.getImageData(0, 0, outW, outH).data;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i]! > 16) return offscreen.toDataURL('image/png');
  }
  return null;
}
