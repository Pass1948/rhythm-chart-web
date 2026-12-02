import { expect, it } from 'vitest';
import { diamondVertices, noteDiamondRadii } from '../src/play/judgeGeometry.ts';
import { keyGuidePosition } from '../src/play/keyGuide.ts';
import { PLAY_CONFIG } from '../src/play/playConfig.ts';
import { createRailShape, editorTestLayout, judgeCircleCenter, yAt } from '../src/play/railGeometry.ts';

it('마름모 꼭짓점은 중심의 위·오른쪽·아래·왼쪽에 있다', () => {
  expect(diamondVertices(20, 35, 12, 9)).toEqual([
    [20, 26], [32, 35], [20, 44], [8, 35],
  ]);
});

it('노트와 흰 윤곽선의 마름모를 같은 원근으로 줄인다', () => {
  const { fill, outline } = noteDiamondRadii(46, 5, 0.5);
  expect(fill).toBe(23);
  expect(outline).toBe(25.5);
  expect(diamondVertices(0, 0, outline, outline * 0.86)[0]).toEqual([0, -21.93]);
});

it('편집기 팝업은 아래로 옮긴 판정선과 키 안내를 같은 배치에서 계산한다', () => {
  const wide = editorTestLayout(480, 560, 4);
  const narrow = editorTestLayout(280, 560, 4);
  expect(wide).toEqual({ laneWidth: 120, spawnY: 10, judgeY: 498, keyLabelY: 536, judgeRadius: 26, noteRadius: 12 });
  expect(narrow.judgeY).toBe(wide.judgeY);
  expect(narrow.noteRadius).toBe(7);
});

it('기존 화면의 새 판정선, 낙하 끝, 키 표시와 터치 안내가 함께 맞춰진다', () => {
  const rail = createRailShape();
  expect(rail.config.judgeY).toBe(1110);
  expect(yAt(rail, 1)).toBe(rail.config.judgeY);
  expect(yAt(rail, rail.bottomProgress)).toBeCloseTo(rail.config.bottomY);
  expect(keyGuidePosition(rail, 0, undefined, undefined, 4).y).toBe(judgeCircleCenter(rail, 0, 4).y);
  expect(PLAY_CONFIG.layout.tapZoneTop).toBe(rail.config.topY);
  expect(PLAY_CONFIG.layout.tapZoneBottom).toBe(rail.config.bottomY);
});
