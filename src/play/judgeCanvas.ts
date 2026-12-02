import { diamondVertices, judgeHeightRatio, type JudgeShape } from './judgeGeometry';

export function traceJudgeTarget(ctx: CanvasRenderingContext2D, shape: JudgeShape, x: number, y: number, radius: number): void {
  ctx.beginPath();
  if (shape === 'circle') {
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    return;
  }
  const [top, right, bottom, left] = diamondVertices(x, y, radius, radius * judgeHeightRatio(shape));
  ctx.moveTo(...top);
  ctx.lineTo(...right);
  ctx.lineTo(...bottom);
  ctx.lineTo(...left);
  ctx.closePath();
}
