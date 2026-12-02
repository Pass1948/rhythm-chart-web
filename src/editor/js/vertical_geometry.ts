/** 세로 편집기와 터치 조작이 공유하는 캔버스 좌표(px). */
export const PAD_TOP = 24; // 레인 키 라벨 띠
export const PAD_BOTTOM = 22;
export const VERTICAL_PADDING = PAD_TOP + PAD_BOTTOM;

export interface ViewSpan {
  start: number;
  span: number;
}

export function verticalGridHeight(height: number): number {
  return height - VERTICAL_PADDING;
}

export function isInGridY(y: number, height: number): boolean {
  return y >= PAD_TOP && y <= height - PAD_BOTTOM;
}

/** 화면 아래(0)에서 위(1)까지, 그리드 안에서의 상대 시간. */
export function verticalFraction(y: number, height: number): number {
  return (height - PAD_BOTTOM - y) / Math.max(1, verticalGridHeight(height));
}

export function msOfY(y: number, view: ViewSpan, height: number): number {
  return view.start + verticalFraction(y, height) * view.span;
}

export function yOfMs(ms: number, view: ViewSpan, height: number): number {
  return height - PAD_BOTTOM - ((ms - view.start) / view.span) * Math.max(1, verticalGridHeight(height));
}
