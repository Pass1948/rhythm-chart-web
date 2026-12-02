// 플레이 화면의 입구: 편집기의 [게임 화면으로 테스트]가 부르는 핸들러(registerPlayHandler 에 등록되는 함수).
// host 안에 플레이 화면을 만들고, 끝나면 소리·WebGL·이벤트·요소를 모두 정리한다(destroy).
import './playOriginal.css';
import './play.css';
import { gotoNote, type PlayChartSource, type PlayRequest, type PlayResult } from '../app/bridge.ts';
import { readEditorHints } from '../chartPlay/editorHints.ts';
import { PlayChartError, toPlayChart } from '../chartPlay/toPlayChart.ts';
import { loadSettingsWithNotes, saveSettings } from '../storage/settingsStore.ts';
import { attachPlayLayout } from '../ui/layout/playLayout';
import { el } from './dom';
import { clampRate } from './playClock';
import { V10C_VIEW } from '../play10c/config10c';
import { coverWidths } from '../play10c/geometry10c';
import { PlayController } from './playController';
import { playVolume } from './playOptionsStore';
import { gameConfigFromSettings } from './playSettings';
import { toPlayResult, type RunSummary } from './playResult';

export type PlayRequestExt = PlayRequest;

function buildPlaySource(source: PlayChartSource, startMs?: number) {
  const hints = readEditorHints(source.difficulty);
  const noteIds = source.noteIds ?? hints.noteIds ?? undefined;
  const build = toPlayChart(source.unityChart, source.difficulty, { noteIds, startMs });
  return { build, hints, bpm: source.bpm ?? hints.bpm ?? 120, beatOriginMs: source.beatOriginMs ?? hints.beatOriginMs };
}

/** 지금 열려 있는 플레이 화면 수(중복 방지). 항상 0 또는 1 */
let openCount = 0;

/** 점검용 카운터: 시작·정리 횟수 (window.__rcwPlayStats) */
interface PlayStats {
  started: number;
  destroyed: number;
}
const stats: PlayStats = { started: 0, destroyed: 0 };
(window as unknown as { __rcwPlayStats?: PlayStats }).__rcwPlayStats = stats;

// 결과 화면의 MISS → 편집기 이동은 main.ts 가 onGotoNote 로 등록한 함수가 처리한다(05단계에서 이쪽 대체 코드를 걷어냈다).

/** 음원(blob 주소)을 읽어 디코딩한다. 실패하면 쉬운 한국어 오류 */
async function loadAudio(context: AudioContext, url: string): Promise<AudioBuffer> {
  let data: ArrayBuffer;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`응답 ${response.status}`);
    data = await response.arrayBuffer();
  } catch {
    throw new PlayChartError('곡 소리를 불러오지 못했어요. 편집기에서 곡을 다시 열어 주세요.');
  }
  try {
    return await context.decodeAudioData(data);
  } catch {
    throw new PlayChartError('곡 소리를 읽을 수 없어요. 파일이 깨졌거나 이 브라우저가 지원하지 않는 형식일 수 있어요.');
  }
}

/** 편집기의 채보를 게임 화면에서 쳐 본다. 끝나면(또는 닫으면) 결과를 돌려주고, 결과 없이 닫으면 null */
export function runPlay(req: PlayRequest, host: HTMLElement): Promise<PlayResult | null> {
  if (openCount > 0) return Promise.resolve(null); // 이미 열려 있음: 두 번 열지 않는다
  openCount += 1;
  stats.started += 1;

  return new Promise<PlayResult | null>((resolve) => {
    const root = el('div', { class: 'rcw-play', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': '게임 화면 테스트', tabindex: '-1' } });
    const stage = el('div', { class: 'rcw-stage' });
    const previousFocus = document.activeElement;
    const background = [...host.children].filter(
      (element): element is HTMLElement => element instanceof HTMLElement && !element.inert && element.id !== 'dlgBurst',
    );
    root.append(stage);
    host.append(root);
    for (const element of background) element.inert = true;
    root.focus({ preventScroll: true });

    let controller: PlayController | null = null;
    let context: AudioContext | null = null;
    let closed = false;
    // 04단계: 무대 배치(창 크기·안전 영역·PC 양옆 패널·태블릿 아래 HUD)는 ui/layout/playLayout.ts 가 맡는다. 창 크기·회전 때 스스로 다시 맞춘다.
    const layout = attachPlayLayout(root, stage, req.editor?.card);
    // [11] 새 화면 10-C: PC 에서 세로 무대 양옆을 불투명하게 덮는다 (창 크기·회전 때 다시 맞춘다)
    const coverL = el('div', { class: 'pl-side-cover' });
    const coverR = el('div', { class: 'pl-side-cover' });
    root.prepend(coverL, coverR);
    const fitCovers = (): void => {
      const fit = layout.last().fit;
      const widths = coverWidths(window.innerWidth, fit.left, V10C_VIEW.width * fit.scale);
      coverL.style.cssText = `left:0;width:${widths.left}px`;
      coverR.style.cssText = `right:0;width:${widths.right}px`;
    };
    fitCovers();
    window.addEventListener('resize', fitCovers);
    window.addEventListener('orientationchange', fitCovers);

    /** 정리하고 결과를 돌려준다 (WebGL·오디오·이벤트·요소 모두 해제) */
    const close = (summary: RunSummary | null, gotoNoteId: number | null): void => {
      if (closed) return;
      closed = true;
      window.removeEventListener('resize', fitCovers);
      window.removeEventListener('orientationchange', fitCovers);
      layout.dispose();
      controller?.dispose();
      controller = null;
      if (context !== null) void context.close().catch(() => undefined);
      context = null;
      root.remove();
      for (const element of background) element.inert = false;
      if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
      openCount -= 1;
      stats.destroyed += 1;
      resolve(summary === null ? null : toPlayResult(summary));
      if (gotoNoteId !== null && gotoNoteId >= 0) gotoNote(gotoNoteId);
    };

    /** 시작 전에 문제가 생겼을 때: 쉬운 안내와 [돌아가기] */
    const fail = (message: string): void => {
      const dialog = el(
        'div',
        { class: 'pl-dialog pink' },
        el('h2', { class: 'pl-dialog-title', text: '플레이를 시작할 수 없어요' }),
        el('p', { class: 'pl-dialog-text', text: message }),
        el('div', { class: 'pl-buttons' }, el('button', { class: 'btn big', text: '편집기로 돌아가기', attrs: { type: 'button' } })),
      );
      const back = dialog.querySelector('button');
      back?.addEventListener('click', () => close(null, null));
      stage.replaceChildren(el('div', { class: 'rcw-loading' }, dialog));
      back?.focus();
    };

    stage.append(el('div', { class: 'rcw-loading' }, el('div', { class: 'pl-dialog mint' }, el('h2', { class: 'pl-dialog-title', text: '불러오는 중...' }), el('p', { class: 'pl-dialog-text', text: '곡과 채보를 준비하고 있어요.' }))));

    void (async () => {
      try {
        const { build, hints, bpm, beatOriginMs } = buildPlaySource(req);
        const AudioCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtor === undefined) throw new PlayChartError('이 브라우저는 소리 재생을 지원하지 않아요. 크롬·엣지·사파리 최신 버전으로 열어 주세요.');
        const audioContext = new AudioCtor();
        context = audioContext;
        const buffer = await loadAudio(audioContext, req.audioUrl);
        if (closed) return;
        // 저장된 설정을 읽는다. 깨졌거나 범위를 벗어난 값은 가까운 값/기본값으로 고쳐지고, 고친 내용은 시작 창에 안내로 보인다
        const { settings, notes: settingsNotes } = loadSettingsWithNotes();
        if (settingsNotes.length > 0) saveSettings({}); // 고친 값을 저장해 같은 안내가 계속 뜨지 않게 한다
        playVolume.reload(); // 음악·효과음 볼륨은 저장된 값에서 다시 읽는다(음소거는 이번 화면을 여는 동안 유지)
        const preset: { startMs?: number; rate?: number; practice?: boolean } = {};
        if (req.startMs !== undefined) preset.startMs = Math.max(0, req.startMs);
        if (req.rate !== undefined) preset.rate = clampRate(req.rate);
        if (req.practice !== undefined) preset.practice = req.practice;
        const editor = req.editor;
        const ctl = new PlayController({
          config: gameConfigFromSettings(settings),
          context: audioContext,
          buffer,
          allNotes: build.notes,
          allNoteIds: build.noteIds,
          title: build.title || '이름 없는 곡',
          difficulty: build.difficulty,
          keyMode: build.keyMode,
          bpm,
          beatOriginMs,
          durationMs: req.durationMs > 0 ? req.durationMs : buffer.duration * 1000,
          preset,
          editorPositionMs: hints.positionMs,
          warnings: [...build.warnings, ...settingsNotes],
          stageScale: () => layout.last().fit.scale,
          setEditing: layout.setEditing,
          editButton: layout.editButton,
          onRunReset: layout.resetCounts,
          reloadChart: editor ? (startMs) => {
            const updated = buildPlaySource(editor.readChart(), startMs);
            if (updated.build.keyMode !== build.keyMode) throw new PlayChartError('키 모드가 바뀌었어요. 편집기로 돌아가 다시 테스트해 주세요.');
            return { notes: updated.build.notes, noteIds: updated.build.noteIds, bpm: updated.bpm, beatOriginMs: updated.beatOriginMs };
          } : undefined,
          onExit: (summary, id) => close(summary, id),
          onSettingsChange: (patch) => {
            saveSettings(patch);
          },
          hitSound: settings.hitSound,
          showJudgeDetail: settings.showJudgeDetail,
          screen: settings.playScreen,
          fallTimeMs10c: settings.fallTimeMs10c,
          songFileName: req.unityChart.song.audio_file || build.title || '이름 없는 곡',
        });
        controller = ctl;
        stage.replaceChildren(ctl.hud.root);
        ctl.attach();
        ctl.start();
      } catch (error) {
        if (closed) return;
        fail(error instanceof Error ? error.message : '알 수 없는 문제가 생겼어요.');
      }
    })();
  });
}
