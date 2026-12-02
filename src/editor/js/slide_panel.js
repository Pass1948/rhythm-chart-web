import { RESOLUTION } from '../../core/schema.ts';
import { hasSlidePoints, SLIDE_PREVIEW_MESSAGE } from '../../core/slidePoints.ts';
import { updateSelected } from './actions.js';
import { FOUR_KEY_LABELS } from './edit_rules.js';
import { addSlidePoint, applySlidePreset, editableSlidePoints, editSlidePoint, slidePointGapWarning, SLIDE_PRESETS } from './slide_edit.ts';
import { gridStep, notes, S, selectedNote, status } from './state.js';

let timeUnit = 'tick';
const toBeats = (ticks) => Number((ticks / RESOLUTION).toFixed(4));
const shownTime = (ticks) => timeUnit === 'beat' ? toBeats(ticks) : ticks;
const timeLabel = () => timeUnit === 'beat' ? '시간 (박)' : '시간 (틱)';
const otherUnit = (ticks) => timeUnit === 'beat' ? `${ticks}틱` : `${toBeats(ticks)}박`;

function configureTimeInput(input) {
  input.step = timeUnit === 'beat' ? 'any' : '1';
  input.min = timeUnit === 'beat' ? '0' : '1';
}

function pointForm(point, index) {
  const { offset_tick, lane, shape } = point;
  return `<form class="slide-point" aria-label="경유점 ${index + 1}" data-offset="${offset_tick}">
    <div class="row">
      <label><span data-slide-time-label>${timeLabel()}</span><input class="num" name="offset" type="number" required value="${shownTime(offset_tick)}"></label>
      <label>도착 레인<select name="lane">${FOUR_KEY_LABELS.map((key, i) =>
        `<option value="${i}" ${lane === i ? 'selected' : ''}>${i} (${key})</option>`).join('')}</select></label>
      <label>형태<select name="shape"><option value="slant" ${shape === 'slant' ? 'selected' : ''}>사선</option><option value="rect" ${shape === 'rect' ? 'selected' : ''}>직각</option></select></label>
    </div>
    <div class="row"><small class="help" data-slide-other-unit>${otherUnit(offset_tick)}</small><button type="submit" class="sm">적용</button>
      <button type="button" class="sm" data-slide-delete aria-label="경유점 ${index + 1} 삭제">삭제</button></div>
  </form>`;
}

export function renderSlidePanel(host, note) {
  const points = editableSlidePoints(note);
  // 가져온 순서 오류는 검사 목록에 표시하되 항목은 시각 순으로 보여 준다.
  const order = points?.map((point, index) => ({ point, index })).sort((a, b) => a.point.offset_tick - b.point.offset_tick);
  const panel = document.createElement('section');
  panel.className = 'slide-panel';
  panel.setAttribute('aria-label', '롱노트 슬라이드');
  panel.innerHTML = `<div class="lbl">롱노트 슬라이드</div>
    <small class="help">시간은 시작 기준입니다 (1박 = ${RESOLUTION}틱). 시간을 바꾸고 적용하면 현재 채보 격자에 맞춥니다.</small>
    ${order?.length ? `<label>시간 단위 <select data-slide-unit>
      <option value="tick" ${timeUnit === 'tick' ? 'selected' : ''}>틱</option>
      <option value="beat" ${timeUnit === 'beat' ? 'selected' : ''}>박</option>
    </select></label>` : ''}
    ${order?.length ? `<div class="slide-points">${order.map(({ point }, i) => pointForm(point, i)).join('')}</div>`
      : points ? '<p class="help">경유점이 없습니다.</p>' : '<p class="help">경유점 형식 오류가 있습니다.</p>'}
    <div class="row">
      ${points ? '<button type="button" class="sm" data-slide-add>점 추가</button>'
        : '<button type="button" class="sm" data-slide-clear>경유점 모두 삭제</button>'}
    </div>
    <div class="row" role="group" aria-label="슬라이드 프리셋">
      ${SLIDE_PRESETS.map(([key, label]) => `<button type="button" class="sm" data-slide-preset="${key}">${label}</button>`).join('')}
    </div>
    <small class="help">프리셋은 시작 레인과 경유점 목록을 바꿀 수 있습니다.</small>
    ${hasSlidePoints(notes()) ? `<p class="help">${SLIDE_PREVIEW_MESSAGE} 슬라이드 판정과 렌더링 지원을 준비 중입니다.</p>` : ''}
    <small class="help slide-feedback" role="status">${order ? slidePointGapWarning(note, order.map(({ point }) => point), S.map) : ''}</small>`;
  host.append(panel);

  const feedback = panel.querySelector('.slide-feedback');
  const apply = (result, focus) => {
    if (!result.ok) {
      feedback.textContent = result.reason;
      status(result.reason, 'warn');
      return;
    }
    const saved = updateSelected({ slide_points: result.points, ...(result.lane === undefined ? {} : { lane: result.lane }) });
    if (!saved.ok) {
      feedback.textContent = saved.reason;
      return;
    }
    host.querySelector(focus)?.focus({ preventScroll: true });
  };
  const current = () => {
    const selected = selectedNote();
    return selected?.id === note.id ? selected : note;
  };
  const forms = panel.querySelectorAll('.slide-point');
  panel.querySelector('[data-slide-unit]')?.addEventListener('change', (event) => {
    const oldUnit = timeUnit;
    timeUnit = event.target.value;
    for (const form of forms) {
      const input = form.elements.offset;
      const value = input.valueAsNumber;
      if (Number.isFinite(value)) input.value = String(shownTime(oldUnit === 'beat' ? Math.round(value * RESOLUTION) : value));
      configureTimeInput(input);
      form.querySelector('[data-slide-time-label]').textContent = timeLabel();
      form.querySelector('[data-slide-other-unit]').textContent = otherUnit(Number(form.dataset.offset));
    }
  });
  forms.forEach((form, i) => {
    const { index, point } = order[i];
    configureTimeInput(form.elements.offset);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = form.elements.offset.valueAsNumber;
      const offset_tick = timeUnit === 'beat' ? Math.round(value * RESOLUTION) : value;
      const lane = Number(form.elements.lane.value);
      const shape = form.elements.shape.value;
      if (offset_tick === point.offset_tick && lane === point.lane && shape === point.shape) return;
      const result = editSlidePoint(current(), index, { offset_tick, lane, shape }, gridStep());
      const changed = result.ok && result.points.find((p) => !points.includes(p));
      apply(result, changed ? `.slide-point[data-offset="${changed.offset_tick}"] input` : '[data-slide-add]');
    });
    form.querySelector('[data-slide-delete]').addEventListener('click', () => {
      apply(editSlidePoint(current(), index, null, gridStep()), '[data-slide-add]');
    });
  });
  panel.querySelector('[data-slide-add]')?.addEventListener('click', () => {
    const result = addSlidePoint(current(), gridStep());
    const added = result.ok && result.points.find((p) => !points.includes(p));
    apply(result, added ? `.slide-point[data-offset="${added.offset_tick}"] input` : '[data-slide-add]');
  });
  panel.querySelector('[data-slide-clear]')?.addEventListener('click', () => {
    apply({ ok: true, points: [] }, '[data-slide-add]');
  });
  for (const button of panel.querySelectorAll('[data-slide-preset]')) {
    button.addEventListener('click', () => {
      const key = button.dataset.slidePreset;
      apply(applySlidePreset(current(), key, gridStep(), S.map), `[data-slide-preset="${key}"]`);
    });
  }
}
