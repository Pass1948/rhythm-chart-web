import { diamondVertices, judgeHeightRatio, noteDiamondRadii, type JudgeShape } from './judgeGeometry';

function appendDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number): void {
  const [top, right, bottom, left] = diamondVertices(x, y, radius, radius * judgeHeightRatio('diamond'));
  ctx.moveTo(...top);
  ctx.lineTo(...right);
  ctx.lineTo(...bottom);
  ctx.lineTo(...left);
  ctx.closePath();
}

export function traceJudgeTarget(ctx: CanvasRenderingContext2D, shape: JudgeShape, x: number, y: number, radius: number): void {
  ctx.beginPath();
  if (shape === 'circle') {
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    return;
  }
  appendDiamond(ctx, x, y, radius);
}

export function drawNoteDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, halfWidth: number, outline: number, color: string, scale: number = 1): void {
  const radii = noteDiamondRadii(halfWidth, outline, scale);
  ctx.save();
  traceJudgeTarget(ctx, 'diamond', x, y, radii.outline);
  // 기존 반투명 노트도 한 번만 칠해지도록 두 경로 사이에 윤곽을 그린다.
  appendDiamond(ctx, x, y, radii.fill);
  ctx.fillStyle = '#fff';
  ctx.fill('evenodd');
  ctx.shadowBlur = 0;
  traceJudgeTarget(ctx, 'diamond', x, y, radii.fill);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}
