import { expect, it } from 'vitest';
import { diamondVertices } from '../src/play/judgeGeometry.ts';

it('마름모 꼭짓점은 중심의 위·오른쪽·아래·왼쪽에 있다', () => {
  expect(diamondVertices(20, 35, 12, 9)).toEqual([
    [20, 26], [32, 35], [20, 44], [8, 35],
  ]);
});
