export type JudgeShape = 'circle' | 'diamond';

// Unity의 기울어진 판정면을 카메라에서 본 세로/가로 비율.
export function judgeHeightRatio(shape: JudgeShape): number {
  return shape === 'diamond' ? 0.86 : 1;
}

type Point = readonly [number, number];

export function diamondVertices(x: number, y: number, halfWidth: number, halfHeight: number): readonly [Point, Point, Point, Point] {
  return [[x, y - halfHeight], [x + halfWidth, y], [x, y + halfHeight], [x - halfWidth, y]];
}

/** 채움과 흰 윤곽의 가로 반폭을 같은 원근 배율로 계산한다. */
export function noteDiamondRadii(halfWidth: number, outline: number, scale: number = 1) {
  return { fill: halfWidth * scale, outline: (halfWidth + outline) * scale };
}
