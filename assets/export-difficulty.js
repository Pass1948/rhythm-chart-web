const exportDifficulties = [
  ['', '기존 난이도'],
  ['EASY', '쉬움'],
  ['NORMAL', '보통 (Normal)'],
  ['HARD', '어려움'],
  ['GLIITCH', 'Glitch'],
]         ;

                                                               

// Unity Chart Sync recognizes the existing GLIITCH wire name.
export function chartForExport                                                (
  chart   , activeIndex        , difficulty                   = '',
)    {
  if (!difficulty) return chart;
  if (!chart.difficulties[activeIndex]) throw new Error('편집 중인 난이도를 찾을 수 없습니다.');

  const copy = structuredClone(chart);
  const active = copy.difficulties[activeIndex];
  active.name = difficulty;
  copy.difficulties = [active];
  return copy;
}

export function mountExportDifficulty(form                 )       {
  const doc = form.ownerDocument;
  const field = doc.createElement('div');
  field.id = 'exportDifficultyField';
  const label = doc.createElement('label');
  label.className = 'lbl sub';
  label.htmlFor = 'exportDifficulty';
  label.textContent = '내보낼 난이도';
  const select = doc.createElement('select');
  select.id = 'exportDifficulty';
  select.setAttribute('aria-describedby', 'exportDifficultyHelp');
  for (const [value, text] of exportDifficulties) {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = text;
    select.append(option);
  }
  const help = doc.createElement('p');
  help.id = 'exportDifficultyHelp';
  help.className = 'help';
  help.textContent = '난이도를 고르면 편집 중인 채보 한 개만 복사해 내보냅니다. 기존 난이도는 원래 내보내기 방식을 유지합니다.';
  field.append(label, select, help);
  form.querySelector('#exportHelp')?.before(field);

  const sync = () => {
    const mode = form.querySelector                  ('input[name=what]:checked')?.value;
    field.hidden = mode === 'audio';
    select.disabled = field.hidden;
  };
  form.addEventListener('change', sync);
  doc.getElementById('btnExport')?.addEventListener('click', () => {
    select.value = '';
    sync();
  });
  sync();
}

export function readExportDifficulty(form                 )                   {
  const select = form.querySelector                   ('#exportDifficulty');
  return exportDifficulties.find(([value]) => !select?.disabled && select?.value === value)?.[0] ?? '';
}
