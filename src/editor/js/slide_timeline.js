import { updateSelected } from './actions.js';
import { addSlidePoint, dragSlidePoint, editSlidePoint, hitSlidePoint, slidePointGapWarning } from './slide_edit.ts';
import { gridStep, keyMode, S, selectedNote, setSelection, status } from './state.js';

const DOUBLE_PRESS_MS = 450;

// 가로·세로 편집기가 같은 선택, 포인터, 미리보기와 저장 규칙을 사용한다.
export class SlideTimelinePoints {
  constructor(canvas, geometry) {
    this.canvas = canvas;
    this.geometry = geometry;
    this.drag = null;
    this.hover = null;
    this.pending = null;
    canvas.addEventListener('lostpointercapture', (e) => {
      if (this.drag?.pointerId === e.pointerId) this.cancelDrag();
    });
    canvas.addEventListener('pointerleave', () => { this.hover = null; });
    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (e.button === 2 && e.pointerType !== 'touch' && !this.drag) this.remove(this.hit(e.offsetX, e.offsetY));
    });
  }

  selectedHold() {
    if (keyMode() !== 4 || S.tool !== 'select' || S.paste) return null;
    const note = selectedNote();
    return note?.type === 'hold' ? note : null;
  }

  hit(x, y, pointerType) {
    const note = this.selectedHold();
    const { contains, path } = this.geometry;
    if (!note || !contains(x, y)) return null;
    const shape = path(note);
    const index = hitSlidePoint(shape, x, y, pointerType === 'touch' ? 12 : 8, contains);
    return index === null ? null : { note, index, marker: shape.markers[index], x, y };
  }

  updateHover(e) {
    this.hover = e.pointerType === 'touch' ? null : this.hit(e.offsetX, e.offsetY);
    if (this.hover) this.canvas.style.cursor = 'grab';
    return !!this.hover;
  }

  start(e) {
    if (this.drag) return true;
    const hit = this.hit(e.offsetX, e.offsetY, e.pointerType);
    if (!hit) return false;
    this.clearPending();
    const { axes } = this.geometry;
    const grab = { ...axes(e.offsetX, e.offsetY), centerTime: axes(hit.marker.x, hit.marker.y).time };
    this.canvas.setPointerCapture(e.pointerId);
    this.canvas.style.cursor = 'grabbing';
    this.hover = null;
    this.drag = { ...hit, grab, pointerId: e.pointerId, result: null, feedback: '' };
    return true;
  }

  move(e) {
    const d = this.drag;
    if (!d) return false;
    if (d.pointerId !== e.pointerId) return true;
    if (this.selectedHold() !== d.note) return this.cancelDrag();
    const pointer = this.geometry.axes(e.offsetX, e.offsetY);
    const result = dragSlidePoint(d.note, d.index, d.grab, pointer, this.geometry, gridStep());
    const feedback = result.ok ? (result.changed ? slidePointGapWarning(d.note, result.points, S.map) : '') : result.reason;
    d.result = result;
    if (feedback !== d.feedback) status(feedback, feedback ? 'warn' : 'info');
    d.feedback = feedback;
    return true;
  }

  finish(e) {
    const d = this.drag;
    if (!d) return false;
    if (d.pointerId !== e.pointerId) return true;
    if (e.type === 'pointercancel' || this.selectedHold() !== d.note) return this.cancelDrag();
    this.move(e);
    this.releaseDrag();
    if (d.result?.ok && d.result.changed) updateSelected({ slide_points: d.result.points });
    this.updateHover(e);
    return true;
  }

  cancelDrag(releaseCapture = true) {
    if (!this.drag) return false;
    if (this.drag.feedback) status('');
    this.releaseDrag(releaseCapture);
    return true;
  }

  releaseDrag(releaseCapture = true) {
    const { pointerId } = this.drag;
    this.drag = null;
    this.canvas.style.cursor = 'default';
    if (releaseCapture && this.canvas.hasPointerCapture(pointerId)) this.canvas.releasePointerCapture(pointerId);
  }

  display(note) {
    const d = this.drag?.note === note ? this.drag : null;
    const hover = this.hover?.note === note ? this.hover : null;
    if ((!d && !hover) || this.selectedHold() !== note) return null;
    if (d) {
      const result = d.result;
      return { points: result?.ok ? result.points : note.slide_points, marker: result?.ok ? result.index : d.index, warn: !!d.feedback };
    }
    return { points: note.slide_points, marker: hover.index, warn: false };
  }

  clearPending() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending = null;
  }

  emptyTarget(x, y) {
    const note = this.selectedHold();
    const { axes, tickAt, laneAt, contains } = this.geometry;
    if (!note || !contains(x, y)) return null;
    const { time, lane } = axes(x, y);
    const tick = tickAt(time);
    return tick > note.tick && tick < note.tick + note.length_tick ? { note, tick, lane: laneAt(lane) } : null;
  }

  // 짧은 첫 클릭은 잠시 기다려, 두 번째 클릭을 기존 단일 클릭과 구별한다.
  clickEmpty(x, y, pointerType, onSingle = () => setSelection([])) {
    const target = this.emptyTarget(x, y);
    if (!target) return false;
    const { note, tick, lane } = target;
    const pending = this.pending;
    this.clearPending();
    if (pending?.note === note && pending.pointerType === pointerType &&
        Math.hypot(x - pending.x, y - pending.y) <= (pointerType === 'touch' ? 20 : 8)) {
      this.apply(addSlidePoint(note, gridStep(), { tick, lane }), note);
      return true;
    }
    const timer = setTimeout(() => {
      this.pending = null;
      if (this.selectedHold() === note) onSingle();
    }, DOUBLE_PRESS_MS);
    this.pending = { x, y, note, pointerType, timer };
    return true;
  }

  deleteHovered() {
    const hover = this.hover;
    if (!hover || this.selectedHold() !== hover.note) return false;
    const current = this.hit(hover.x, hover.y);
    if (current?.index === hover.index) return this.remove(current);
    this.hover = null;
    return true;
  }

  remove(hit) {
    if (!hit || this.selectedHold() !== hit.note) return false;
    this.clearPending();
    if (this.apply(editSlidePoint(hit.note, hit.index, null, gridStep()), hit.note)) this.hover = null;
    return true;
  }

  apply(result, note) {
    if (!result.ok) {
      status(result.reason, 'warn');
      return false;
    }
    const saved = updateSelected({ slide_points: result.points });
    if (!saved.ok) return false;
    const warning = slidePointGapWarning(note, result.points, S.map);
    status(warning, warning ? 'warn' : 'info');
    return true;
  }
}
