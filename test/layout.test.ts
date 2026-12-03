// 반응형 배치 계산과 마크업의 탭 소속을 확인한다.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isInGridY, msOfY, yOfMs } from '../src/editor/js/vertical_geometry';
import { actionOnMove, clampSpan, computePlayLayout, dragScroll, layoutModeOf, pinchView, startPinch, isPhoneLandscape, TAB_CARDS } from '../src/ui/layout/layoutLogic';

describe('편집기 탭의 카드 구성', () => {
  it('검사 카드 생성 요약에 고급 규칙과 검사 기준의 차이를 안내한다', () => {
    const html = readFileSync('src/editor/index.html', 'utf8');
    const details = html.match(/id="generationReasons"[\s\S]*?<\/details>/)?.[0];
    expect(details).toContain('고급 규칙 값을 바꾸면 편집기 검사는 기본 프리셋 기준으로 경고합니다.');
  });
  it('선택한 노트 패널은 편집 탭의 세로 캔버스 아래에 있고 오류·경고 목록은 검사 탭에 있다', () => {
    const html = readFileSync('src/editor/index.html', 'utf8');
    const editCard = html.match(new RegExp(`<section [^>]*data-tab="edit"[^>]*id="${TAB_CARDS.edit[0]}"[^>]*>([\\s\\S]*?)</section>`))?.[1];
    const inspectCard = html.match(new RegExp(`<section [^>]*data-tab="inspect"[^>]*id="${TAB_CARDS.inspect[0]}"[^>]*>([\\s\\S]*?)</section>`))?.[1];
    expect(editCard).toMatch(/id="vertical"[\s\S]*id="selectedPanel"[\s\S]*id="selectedBody"/);
    expect(inspectCard).toContain('id="issueList"');
    expect(inspectCard).not.toContain('id="selectedPanel"');
    expect(html.match(/id="selectedPanel"/g)).toHaveLength(1);
  });
});

describe('화면 크기 기준', () => {
  it('모바일·태블릿·PC·가로 모바일을 나눈다', () => {
    expect(layoutModeOf(390, 844)).toBe('mobile');
    expect(layoutModeOf(639, 1000)).toBe('mobile');
    expect(layoutModeOf(640, 900)).toBe('tablet');
    // 04b: PC 3열은 폭 960 이상, 그보다 좁으면 하단 탭 배치(단일 기준)
    expect(layoutModeOf(1023, 768)).toBe('tablet');
    expect(layoutModeOf(1024, 768)).toBe('pc');
    expect(layoutModeOf(1024, 768)).toBe('pc');
    expect(layoutModeOf(844, 390)).toBe('mobile');
    expect(layoutModeOf(1000, 400)).toBe('mobile');
    expect(layoutModeOf(1280, 400)).toBe('pc');
    expect(isPhoneLandscape(844, 390)).toBe(true);
    expect(isPhoneLandscape(1280, 400)).toBe(false);
  });
});

describe('손가락 조작 계산', () => {
  it('핀치로 벌리면 구간이 짧아지고 한계 안에 머문다', () => {
    const view = { start: 1000, span: 6000 };
    const a = startPinch(view, 200, 400, 100);
    const zoomIn = pinchView(a, 200, 200, 400);
    expect(zoomIn.span).toBeCloseTo(3000, 5);
    const zoomOut = pinchView(a, 50, 200, 400);
    expect(zoomOut.span).toBeCloseTo(12000, 5);
    expect(pinchView(a, 100000, 200, 400).span).toBe(clampSpan(0));
    expect(clampSpan(1e9)).toBe(40000);
  });
  it('핀치 중 가운데 점 밑의 곡 시각이 그대로다', () => {
    const view = { start: 1000, span: 6000 };
    const a = startPinch(view, 150, 400, 100);
    const next = pinchView(a, 250, 150, 400);
    const t = (400 - 22 - 150) / (400 - 46);
    expect(next.start + t * next.span).toBeCloseTo(a.anchorMs, 5);
  });
  it('핀치의 시간 범위는 라벨 띠 바로 아래에서 시작한다', () => {
    const view = { start: 1000, span: 6000 };
    expect(startPinch(view, 24, 400, 100).anchorMs).toBe(7000);
    expect(startPinch(view, 378, 400, 100).anchorMs).toBe(1000);
  });
  it('한 손가락 스크롤은 손가락 밑 시각을 유지한다', () => {
    expect(dragScroll(1000, 6000, 0, 400)).toBe(1000);
    expect(dragScroll(1000, 6000, 36, 446)).toBeCloseTo(1000 + (36 / 400) * 6000, 5);
  });
  it('도구에 따라 한 손가락 끌기 동작이 다르다', () => {
    expect(actionOnMove('select', false)).toBe('scroll');
    expect(actionOnMove('tap', false)).toBe('scroll');
    expect(actionOnMove('hold', false)).toBe('drag-create');
    expect(actionOnMove('burst', false)).toBe('drag-create');
    expect(actionOnMove('select', true)).toBe('paste-preview');
  });
});

describe('세로 편집기 그리드 좌표', () => {
  it('시간과 y가 왕복하고 라벨 띠 바로 아래부터 노트 편집이 가능하다', () => {
    const view = { start: -500, span: 6000 };
    const height = 400;
    expect(yOfMs(5500, view, height)).toBe(24);
    expect(yOfMs(-500, view, height)).toBe(378);
    expect(msOfY(yOfMs(1321.5, view, height), view, height)).toBeCloseTo(1321.5);
    expect(isInGridY(23.99, height)).toBe(false);
    expect(isInGridY(24, height)).toBe(true);
    expect(isInGridY(378.01, height)).toBe(false);
  });
});

describe('플레이 화면 배치', () => {
  it('무대는 항상 세로 720x1280 비율', () => {
    for (const [w, h] of [[390, 844], [844, 390], [768, 1024], [1280, 720], [1920, 1080]] as const) {
      const r = computePlayLayout(w, h);
      expect(r.stageHeight / r.stageWidth).toBeCloseTo(1280 / 720, 5);
      expect(r.fit.left).toBeGreaterThanOrEqual(0);
      expect(r.fit.left + r.stageWidth).toBeLessThanOrEqual(w + 0.001);
      expect(r.fit.top + r.stageHeight).toBeLessThanOrEqual(h + 0.001);
    }
  });
  it('PC 는 양옆 패널, 태블릿은 아래 HUD, 모바일은 아무것도 없다', () => {
    expect(computePlayLayout(1280, 720).sidePanelWidth).toBeGreaterThan(180);
    expect(computePlayLayout(1920, 1080).mode).toBe('pc');
    const t = computePlayLayout(768, 1024);
    expect(t.bottomBarHeight).toBeGreaterThan(0);
    expect(t.fit.top + t.stageHeight).toBeLessThanOrEqual(1024 - t.bottomBarHeight + 0.001);
    const p = computePlayLayout(390, 844);
    expect([p.sidePanelWidth, p.bottomBarHeight]).toEqual([0, 0]);
    const l = computePlayLayout(844, 390);
    expect(l.mode).toBe('phone-landscape');
    expect(l.fit.left + l.stageWidth / 2).toBeCloseTo(422, 3);
  });
  it('안전 영역만큼 무대를 안쪽으로 놓는다', () => {
    const r = computePlayLayout(390, 844, { top: 47, right: 0, bottom: 34, left: 0 });
    expect(r.fit.top).toBeGreaterThanOrEqual(47);
    expect(r.fit.top + r.stageHeight).toBeLessThanOrEqual(844 - 34 + 0.001);
  });
  it('채보 편집 카드는 폭 300px 이상인 옆 패널에 배치한다', () => {
    expect(computePlayLayout(1080, 800).editCardDocked).toBe(false);
    expect(computePlayLayout(1113, 800).editCardDocked).toBe(false);
    expect(computePlayLayout(1114, 800).editCardDocked).toBe(true);
    expect(computePlayLayout(1280, 720).editCardDocked).toBe(true);
    expect(computePlayLayout(768, 1024).editCardDocked).toBe(false);
    expect(computePlayLayout(390, 844).editCardDocked).toBe(false);
    expect(computePlayLayout(844, 390).editCardDocked).toBe(false);
  });
  it('안전 영역 안에 카드 폭이 부족하면 접이식 편집 화면을 쓴다', () => {
    const layout = computePlayLayout(1114, 800, { top: 0, right: 24, bottom: 0, left: 0 });
    expect(layout.sidePanelWidth).toBeGreaterThan(0);
    expect(layout.editCardDocked).toBe(false);
  });
});
