import { icon } from './icons.js';
import { analyzeTrace } from './analysis.js';
import { mountCycleCompiler } from './cycle-c.js';

const $ = id => document.getElementById(id);
const stageNames = ['Fetch', 'Decode', 'Rename', 'Dispatch', 'Issue', 'Execute', 'Writeback', 'Retire'];
const stageClass = stage => 'stage-' + (stage || 'idle').toLowerCase();
const e = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const defaults = {
  fetchWidth: 2, decodeWidth: 2, issueWidth: 2, retireWidth: 2, robSize: 16, queueSize: 12,
  aluLatency: 1, mulLatency: 4, branchLatency: 1, hitLatency: 2, missLatency: 8,
  aluUnits: 2, mulUnits: 1, memoryUnits: 1, branchUnits: 1,
  predictor: 'adaptive', cycles: 256,
};
const fields = {
  fetchWidth: ['Fetch width', 1, 4], decodeWidth: ['Decode / rename width', 1, 4],
  issueWidth: ['Issue width', 1, 4], retireWidth: ['Retire width', 1, 4],
  robSize: ['Reorder buffer capacity', 2, 40], queueSize: ['Issue queue capacity', 1, 32],
  aluLatency: ['Integer ALU latency', 1, 16], mulLatency: ['Multiply latency', 1, 32],
  branchLatency: ['Branch latency', 1, 16], hitLatency: ['Cache hit latency', 1, 32],
  missLatency: ['Cache miss latency', 1, 64], cycles: ['Cycle limit', 1, 512],
  aluUnits: ['Integer ALUs', 1, 4], mulUnits: ['Multipliers', 1, 4],
  memoryUnits: ['Load / store units', 1, 4], branchUnits: ['Branch units', 1, 4],
  predictor: ['Branch predictor'],
};

const state = {
  samples: [], trace: null, sample: null, config: { ...defaults }, index: 0, selected: null,
  userConfig: { ...defaults },
  queueTab: 'rob', machineTab: 'registers', page: 'simulation', speed: 1,
  timer: null, playing: false, request: 0, loading: true, error: '',
  compareRuns: null, comparisonRequest: 0, analysisRun: null, reduced: preference('cyclescope-motion') === 'true',
};
let toastTimeout;

function preference(key, value) {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setTheme(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = mode;
  document.querySelector('meta[name="theme-color"]').content = mode === 'light' ? '#f3f4f8' : '#101118';
  document.querySelectorAll('[data-theme-choice]').forEach(button => {
    button.setAttribute('aria-pressed', button.dataset.themeChoice === mode);
  });
  preference('cyclescope-theme', mode);
}

function motionAllowed() {
  return !state.reduced && !matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function paint(container, markup) {
  const active = container.contains(document.activeElement) && document.activeElement.dataset.key;
  container.innerHTML = markup;
  if (active) [...container.querySelectorAll('[data-key]')]
    .find(item => item.dataset.key === active)?.focus({ preventScroll: true });
}

function showToast(message) {
  clearTimeout(toastTimeout);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimeout = setTimeout(() => { $('toast').hidden = true; }, 4500);
}

async function requestTrace(source, config) {
  const response = await fetch('/api/simulate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, config }),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new Error(failure?.error || 'The simulator returned HTTP ' + response.status + '.');
  }
  const data = await response.json();
  const history = new Map();
  for (const snapshot of data.snapshots) {
    for (const instruction of snapshot.instructions) {
      if (!history.has(instruction.id)) history.set(instruction.id, []);
      history.get(instruction.id).push([snapshot.cycle, instruction]);
    }
  }
  data.history = history;
  return data;
}

function renderPresets() {
  const sample = state.sample?.id;
  $('presets').innerHTML = state.samples.filter(item => !item.hidden).map(item =>
    '<button type="button" class="nav-item sample' + (sample === item.id ? ' active' : '') +
    '" data-sample="' + e(item.id) + '"' + (sample === item.id ? ' aria-current="true"' : '') + '>' +
    icon(item.icon) + e(item.title) + '</button>').join('');
}

async function loadProgram(sample, config, initialCycle = 0, keepErrorInDialog = false) {
  const request = ++state.request;
  stop(false);
  state.loading = true;
  state.error = '';
  renderTransport();
  try {
    const trace = await requestTrace(sample.source, config);
    if (request !== state.request) return false;
    state.trace = trace;
    state.analysisRun = null;
    ++state.comparisonRequest;
    state.sample = sample;
    state.config = { ...config };
    state.index = Math.min(initialCycle, trace.snapshots.length - 1);
    state.selected = trace.snapshots[state.index].instructions.find(d => d.op === 'MUL')?.id ?? null;
    state.loading = false;
    $('engine-status').className = 'engine-status online';
    renderPresets();
    render();
    if (state.page === 'analysis') renderAnalysis();
    return true;
  } catch (error) {
    if (request !== state.request) return false;
    state.loading = false;
    if (!state.trace) $('engine-status').className = 'engine-status offline';
    if (keepErrorInDialog) {
      $('assembly-error').textContent = error.message;
      $('assembly-error').hidden = false;
    } else {
      state.error = error.message;
      showToast(error.message);
    }
    render();
    if (state.page === 'analysis') renderAnalysis();
    return false;
  }
}

const now = () => state.trace?.snapshots[state.index];
const total = () => (state.trace?.snapshots.length ?? 1) - 1;
const last = trace => trace.snapshots.at(-1);
const ipc = snapshot => snapshot.cycle ? snapshot.metrics.retired / snapshot.cycle : 0;
const pad = value => String(value).padStart(2, '0');
const idLabel = id => 'I' + pad(id);
const pLabel = id => id >= 0 ? 'P' + id : '—';
const tag = (text, stage) => '<span class="table-status ' + stageClass(stage) + '"><span class="stage-dot"></span>' + e(text) + '</span>';

function historyAt(id, cycle = state.index) {
  const records = state.trace?.history.get(id);
  if (!records) return null;
  for (let index = records.length - 1; index >= 0; --index) {
    if (records[index][0] <= cycle) return records[index][1];
  }
  return null;
}

function renderMetrics(snapshot) {
  const metrics = snapshot?.metrics;
  const items = [
    ['Cycles elapsed', snapshot ? pad(snapshot.cycle) : '—', snapshot ? 'of ' + pad(total()) + ' simulated cycles' : 'Simulated clock', 'clock', 'accent', []],
    ['Instructions retired', metrics ? pad(metrics.retired) : '—', 'Committed in program order', 'checkCircle', 'green', []],
    ['Instructions per cycle', snapshot ? ipc(snapshot).toFixed(2) : '—', 'Average IPC', 'activity', 'cyan', state.trace?.snapshots.slice(Math.max(0, state.index - 8), state.index + 1).map(item => ipc(item) / 2) ?? []],
    ['Stall cycles', metrics ? pad(metrics.stallCycles) : '—', snapshot ? snapshot.waiting + ' waiting this cycle' : 'Pipeline backpressure', 'hourglass', 'violet', []],
  ];
  $('metrics').innerHTML = items.map(([label, value, detail, glyph, tone, bars]) =>
    '<article class="metric-card" style="--metric:var(--' + tone + ')"><div class="metric-label">' + e(label) + '</div>' +
    '<strong class="metric-value">' + e(value) + '</strong><div class="metric-detail">' + e(detail) + '</div>' +
    '<span class="metric-icon">' + icon(glyph) + '</span>' +
    (bars.length ? '<span class="metric-track" aria-hidden="true">' + bars.map(height =>
      '<i style="height:' + Math.min(17, 2 + height * 45).toFixed(2) + 'px"></i>').join('') + '</span>' : '') + '</article>').join('');
}

function renderPipeline(snapshot, animate) {
  const instructions = snapshot?.instructions ?? [];
  const moving = animate && motionAllowed();
  const positions = moving
    ? new Map([...$('pipeline').querySelectorAll('.instruction-chip[data-instruction]')]
      .map(chip => [chip.dataset.instruction, chip.getBoundingClientRect()]))
    : new Map();
  paint($('pipeline'), stageNames.map(stage => {
    const rows = instructions.filter(d => d.stage === stage);
    return '<section class="stage ' + stageClass(stage) + '" aria-label="' + stage + ' stage"><div class="stage-name">' +
      '<span class="stage-dot"></span>' + stage + '<span class="stage-count">' + rows.length + '</span></div>' +
      '<div class="stage-lane">' + (rows.length ? rows.map(d => '<button type="button" data-key="pipe-' + d.id +
        '" data-instruction="' + d.id + '" class="instruction-chip' + (state.selected === d.id ? ' selected' : '') +
        '" aria-pressed="' + (state.selected === d.id) + '" title="' + e(d.text + (d.wait ? ' · ' + d.wait : '')) + '">' +
        e(d.op) + '<span>' + idLabel(d.id) + '</span></button>').join('') :
        '<div class="stage-empty" aria-label="Empty">—</div>') + '</div></section>';
  }).join(''));
  if (moving) {
    const frame = $('pipeline').getBoundingClientRect();
    for (const chip of $('pipeline').querySelectorAll('[data-instruction]')) {
      const position = positions.get(chip.dataset.instruction);
      if (!position) continue;
      const newPosition = chip.getBoundingClientRect();
      const x = newPosition.left - position.left;
      const y = newPosition.top - position.top;
      if (Math.abs(x) <= 1 && Math.abs(y) <= 1) continue;
      const flight = document.createElement('span');
      flight.className = chip.className + ' instruction-flight ' + chip.closest('.stage').classList[1];
      flight.innerHTML = chip.innerHTML;
      flight.setAttribute('aria-hidden', 'true');
      Object.assign(flight.style, {
        left: (position.left - frame.left) + 'px', top: (position.top - frame.top) + 'px',
        width: newPosition.width + 'px', height: newPosition.height + 'px',
      });
      $('pipeline').append(flight);
      chip.style.opacity = '0';
      const animation = flight.animate(
        [{ transform: 'none', opacity: .85 }, { transform: 'translate(' + x + 'px,' + y + 'px)', opacity: 1 }],
        { duration: Math.max(90, Math.min(245, 190 / state.speed)), easing: 'cubic-bezier(.24,.65,.42,1)' },
      );
      const cleanup = () => { chip.style.opacity = ''; flight.remove(); };
      animation.finished.then(cleanup, cleanup);
    }
  }
  const squashed = instructions.filter(d => d.stage === 'Squashed');
  $('recovery').hidden = !squashed.length;
  paint($('recovery'), squashed.length ? '<span>' + icon('branch', 14) + squashed.length + ' squashed</span>' +
    squashed.map(d => '<button class="instruction-chip stage-squashed" data-key="squash-' + d.id +
      '" data-instruction="' + d.id + '" type="button">' + e(d.op) + '<span>' + idLabel(d.id) + '</span></button>').join('') : '');
}

function transportStatus() {
  if (state.loading) return ['Loading trace', ''];
  if (state.error && !state.trace) return ['Engine unavailable', 'error'];
  if (state.playing) return ['Running', 'running'];
  if (state.trace && state.index === total()) {
    if (state.trace.outcome === 'fault') return ['Program fault', 'error'];
    if (state.trace.outcome === 'cycle-limit') return ['Cycle limit reached', 'error'];
    return ['Complete', 'complete'];
  }
  return [state.index === 0 ? 'Ready' : 'Paused', ''];
}

function renderTransport() {
  const limit = total();
  const scrubber = $('scrubber');
  scrubber.max = limit;
  scrubber.value = state.index;
  scrubber.disabled = state.loading || !state.trace;
  scrubber.style.setProperty('--progress', (limit ? state.index / limit * 100 : 0) + '%');
  scrubber.setAttribute('aria-valuetext', 'Cycle ' + state.index + ' of ' + limit);
  $('cycle-start').textContent = pad(state.index);
  $('cycle-end').textContent = pad(limit);
  $('run').innerHTML = icon(state.playing ? 'pause' : 'play', 15) + (state.playing ? 'Pause' : 'Run');
  $('run').disabled = state.loading || !state.trace;
  $('reset').disabled = state.loading || !state.trace || state.index === 0;
  $('step-back').disabled = state.loading || !state.trace || state.index === 0;
  $('step-next').disabled = state.loading || !state.trace || state.index === limit;
  const [label, status] = transportStatus();
  const pill = $('simulation-status');
  if (pill.textContent !== label) pill.innerHTML = '<span class="status-dot"></span>' + label;
  pill.className = 'status-pill ' + status;
  $('pipeline-subtitle').textContent = state.sample ? state.sample.title + ' · Live cycle state' :
    state.error || 'Loading simulator…';
}

function syntax(line) {
  const pattern = /([;#].*)|\b(MOV|ADDI?|SUB|MUL|LD|ST|BEQ|BNE|HALT)\b|\b(R[0-7])\b|\b(\d+)\b/gi;
  let cursor = 0;
  let html = '';
  for (const match of line.matchAll(pattern)) {
    const [word, comment, op, register] = match;
    const type = comment ? 'comment' : op ? 'op' : register ? 'reg' : 'number';
    html += e(line.slice(cursor, match.index)) + '<span class="code-' + type + '">' + e(word) + '</span>';
    cursor = match.index + word.length;
  }
  return html + e(line.slice(cursor));
}

function renderSource(snapshot) {
  $('source-file').textContent = state.sample?.file ?? 'program.asm';
  if (!state.sample) return paint($('source-code'), '');
  const live = new Map();
  for (const d of snapshot?.instructions ?? []) {
    const previous = live.get(d.line);
    if (previous?.id === state.selected) continue;
    live.set(d.line, d);
  }
  const firstInstance = new Map();
  for (const [id, records] of state.trace.history) {
    const d = records[0][1];
    if (!firstInstance.has(d.line)) firstInstance.set(d.line, id);
  }
  paint($('source-code'), state.sample.source.replace(/\r/g, '').replace(/\n$/, '').split('\n').map((line, index) => {
    const d = live.get(index + 1);
    const known = d?.id ?? firstInstance.get(index + 1);
    const selected = state.selected !== null && (d?.id === state.selected || (!d && known === state.selected));
    return '<button type="button" class="source-line ' + stageClass(d?.stage) + (d ? ' current' : '') +
      '" data-key="line-' + index + '"' + (known ? ' data-instruction="' + known + '" aria-pressed="' + selected + '"' : ' disabled') + '>' +
      '<span class="line-num">' + pad(index + 1) + '</span><span class="code-text">' + syntax(line) +
      '</span><span class="line-stage">' + (d ? d.stage : '') + '</span></button>';
  }).join(''));
}

function renderQueue(snapshot) {
  const tab = state.queueTab;
  $('queue-tabs').querySelectorAll('button').forEach(item => item.setAttribute('aria-pressed', item.dataset.queue === tab));
  if (!snapshot) return paint($('queue-content'), '<p class="empty-panel">Waiting for a cycle trace.</p>');
  if (tab === 'units') {
    $('queue-capacity').textContent = snapshot.units.reduce((sum, unit) => sum + unit.busy.length, 0) + ' busy';
    return paint($('queue-content'), '<div class="unit-list">' + snapshot.units.map(unit =>
      '<div class="unit-row"><span>' + e(unit.name) + '</span><div>' + unit.busy.map(id =>
        '<button type="button" data-key="unit-' + id + '" data-instruction="' + id + '">' + idLabel(id) + '</button>').join('') +
      '<span class="mono">' + unit.busy.length + ' / ' + unit.capacity + '</span></div></div>').join('') + '</div>');
  }
  const ids = snapshot[tab];
  const inRob = tab === 'rob';
  $('queue-capacity').textContent = ids.length + ' / ' + state.trace.config[inRob ? 'robSize' : 'queueSize'];
  if (!ids.length) return paint($('queue-content'), '<p class="empty-panel">' + (inRob ? 'The reorder buffer is empty.' : 'The issue queue is empty.') + '</p>');
  const rows = ids.map((id, index) => {
    const d = snapshot.instructions.find(item => item.id === id);
    const status = d.wait && !inRob ? 'Waiting' : d.stage === 'Writeback' ? 'Ready' : d.stage;
    return '<tr' + (state.selected === id ? ' class="table-selected"' : '') + '><td class="table-id">' +
      idLabel(id) + (inRob && index === 0 ? '<span class="head-marker" title="Head of the reorder buffer">●</span>' : '') +
      '</td><td><button class="table-inst" type="button" data-key="queue-' + id + '" data-instruction="' + id +
      '" title="' + e(d.text) + '" aria-label="Inspect ' + e(d.text) + '">' + e(d.op) + '</button></td>' +
      '<td class="table-dest">' + pLabel(d.dest) + '</td><td>' + tag(status, d.stage) + '</td>' +
      (inRob ? '' : '<td class="wait-cell" title="' + e(d.wait) + '">' + e(d.wait || '—') + '</td>') + '</tr>';
  }).join('');
  paint($('queue-content'), '<table class="data-table"><thead><tr><th scope="col">ID</th><th scope="col">Op</th>' +
    '<th scope="col">Dest</th><th scope="col">State</th>' + (inRob ? '' : '<th scope="col">Wait reason</th>') +
    '</tr></thead><tbody>' + rows + '</tbody></table>');
}

function stageExplanation(d) {
  if (d.fault) return d.fault;
  if (d.wait) return d.wait;
  switch (d.stage) {
    case 'Fetch': return 'Fetched from PC ' + d.pc + ' into the front end.';
    case 'Decode': return 'Decoded and waiting for its next rename slot.';
    case 'Rename': return 'Operands mapped to physical registers. This instruction now has a ROB entry.';
    case 'Dispatch': return 'In the issue queue. It can issue when its operands and unit are ready.';
    case 'Issue': return 'Operands latched and a functional unit reserved.';
    case 'Execute': return d.complete ? 'Execution finished. Result is available at the next writeback.' :
      'Executing on the ' + d.unit + '. Scheduled to finish at cycle ' + d.finish + '.';
    case 'Writeback': return 'Execution complete. Retirement waits for older instructions in the ROB.';
    case 'Retire': return 'Committed in program order at cycle ' + d.since + '.';
    case 'Squashed': return 'Discarded during recovery. Its speculative result cannot retire.';
    default: return 'Select a cycle where this instruction is present.';
  }
}

function renderInspector(snapshot) {
  const id = state.selected ?? snapshot?.instructions.find(d => d.stage === 'Execute')?.id ??
    snapshot?.instructions.find(d => d.stage === 'Dispatch')?.id ?? snapshot?.instructions[0]?.id;
  const d = historyAt(id);
  const first = state.trace?.history.get(id)?.[0];
  $('inspector-id').textContent = id ? idLabel(id) : '—';
  if (!d) {
    return paint($('inspector'), '<p class="empty-panel">' + (first ?
      'This instruction first appears at cycle ' + first[0] + '.<br><button type="button" class="history-button" data-jump="' +
      first[0] + '">Jump to cycle ' + first[0] + ' →</button>' :
      'Select an instruction in the pipeline, source code, or core queues.') + '</p>');
  }
  const operands = d.sources.map(source => {
    const content = 'R' + source.reg + ' → ' + pLabel(source.phys) + '<small class="' +
      (source.ready ? '' : 'pending') + '">' + (source.ready ? e(source.value) : 'wait') + '</small>';
    return source.producer > 0 ? '<button type="button" class="operand" data-key="producer-' + source.producer +
      '" data-instruction="' + source.producer + '" title="Inspect producer ' + idLabel(source.producer) +
      '">' + content + '</button>' : '<span class="operand">' + content + '</span>';
  }).join('');
  const kv = (label, value) => '<div class="inspector-kv"><span>' + label + '</span><strong>' + e(value) + '</strong></div>';
  const headline = '<div class="inspector-instruction ' + stageClass(d.stage) + '"><code>' +
    syntax(d.text) + '</code>' + tag(d.stage, d.stage) + '</div>';
  const assemblyLine = state.sample?.cSource && state.sample.source.split('\n')[d.line - 1];
  const cLine = /; C line (\d+)$/.exec(assemblyLine || '')?.[1];
  paint($('inspector'), headline + '<div class="inspector-info">' + kv('Functional unit', d.unit) +
    (cLine ? kv('C source line', cLine) : '') +
    kv('Destination', d.dest >= 0 ? 'R' + d.archDest + ' → ' + pLabel(d.dest) : '—') +
    (d.result === null ? '' : kv('Result', d.result)) +
    (d.address === null ? '' : kv('Address', 'word ' + d.address + (d.cache ? ' · ' + d.cache : ''))) +
    (d.branch ? kv('Prediction', d.branch.predicted ? 'Taken' : 'Not taken') +
      (d.branch.taken === null ? '' : kv('Outcome', d.branch.taken ? 'Taken' : 'Not taken')) : '') +
    '</div>' + (operands ? '<div class="operand-row" aria-label="Source operands">' + operands + '</div>' : '') +
    '<div class="inspector-note ' + stageClass(d.stage) + '">' + icon('info', 13) + '<span>' +
    e(stageExplanation(d)) + '</span></div>' + (d.since < state.index && ['Retire','Squashed','Fault'].includes(d.stage) ?
      '<button type="button" class="history-button" data-jump="' + d.since + '">Jump to cycle ' + d.since + ' →</button>' : ''));
}

function eventList(events) {
  if (!events.length) return '<p class="empty-panel">No recorded events this cycle.</p>';
  return '<div class="event-list">' + events.map(event =>
    '<div class="event-row"><span class="event-kind">' + e(event.type) + '</span><span>' +
    '<button type="button" class="inline-id" data-key="event-' + e(event.type) + '-' + event.id +
    '" data-instruction="' + event.id + '">' + idLabel(event.id) + '</button>' + e(event.detail) + '</span></div>').join('') + '</div>';
}

function registerGrid(cells) {
  return '<div class="register-grid">' + cells.map(([label, text, className = '']) =>
    '<div class="register-cell ' + className + '"><span>' + e(label) + '</span><strong title="' +
    e(text) + '">' + e(text) + '</strong></div>').join('') + '</div>';
}

function renderMachine(snapshot) {
  const tab = state.machineTab;
  $('machine-tabs').querySelectorAll('button').forEach(item => item.setAttribute('aria-pressed', item.dataset.machine === tab));
  if (!snapshot) return paint($('machine-content'), '<p class="empty-panel">Waiting for a cycle trace.</p>');
  const m = snapshot.metrics;
  $('machine-meta').textContent = 'Branch accuracy ' + (m.branches ? Math.round(m.correct / m.branches * 100) + '%' : '—') +
    '  ·  Cache misses ' + m.cacheMisses;
  let html;
  switch (tab) {
    case 'registers':
      html = registerGrid(snapshot.physical.map((p, index) => ['P' + index, p.live ?
        (p.ready ? p.value : 'Pending') : 'Free', p.live ? (p.ready ? '' : 'pending') : 'free']));
      break;
    case 'mapping':
      html = '<table class="data-table"><thead><tr><th>Register</th><th>Rename map</th><th>Committed map</th>' +
        '<th>Committed value</th></tr></thead><tbody>' + snapshot.rename.map((p, index) => '<tr><td class="mono">R' +
          index + '</td><td class="table-dest">' + pLabel(p) + '</td><td class="mono">' + pLabel(snapshot.committedMap[index]) +
          '</td><td class="mono">' + snapshot.architecture.registers[index] + '</td></tr>').join('') + '</tbody></table>';
      break;
    case 'cache':
      html = registerGrid(snapshot.cache.map((word, index) => ['Line ' + index, word < 0 ? 'Empty' : 'Word ' + word,
        word < 0 ? 'free' : 'changed'])) + '<p class="empty-panel">' + m.cacheHits + ' hits · ' + m.cacheMisses + ' misses</p>';
      break;
    case 'memory':
      html = registerGrid(snapshot.architecture.memory.map((value, index) => ['Word ' + pad(index), value, value ? 'changed' : '']));
      break;
    default: html = eventList(snapshot.events);
  }
  paint($('machine-content'), html);
}

function render(animate = false) {
  const snapshot = now();
  renderMetrics(snapshot);
  renderPipeline(snapshot, animate);
  renderTransport();
  renderSource(snapshot);
  renderQueue(snapshot);
  renderInspector(snapshot);
  renderMachine(snapshot);
  const complete = state.trace?.verified && state.index === total();
  $('validation-footer').className = complete ? 'verified' : '';
  $('validation-footer').innerHTML = complete ? icon('checkCircle', 13) + 'Interpreter verified' : '';
  if (snapshot?.architecture.fault) $('validation-footer').innerHTML += ' · ' + e(snapshot.architecture.fault);
}

function stepTo(value, animate = true) {
  if (state.loading || !state.trace) return;
  state.index = Math.min(total(), Math.max(0, value));
  if (state.index === total()) stop(false);
  render(animate);
}

function stop(shouldRender = true) {
  clearInterval(state.timer);
  state.timer = null;
  state.playing = false;
  if (shouldRender) renderTransport();
}

function play() {
  if (!state.trace || state.loading) return;
  if (state.playing) return stop();
  if (state.index === total()) stepTo(0, false);
  state.playing = true;
  renderTransport();
  state.timer = setInterval(() => stepTo(state.index + 1), 675 / state.speed);
}

function field(name, config, prefix = '') {
  const [label, min, max] = fields[name];
  const value = config[name];
  const attr = ' name="' + e(name) + '" id="' + e(prefix + name) + '"';
  const input = name === 'predictor' ? '<select' + attr + '>' +
    [['adaptive','Adaptive (2-bit)'], ['taken','Always taken'], ['not-taken','Always not taken']].map(([model, title]) =>
      '<option value="' + model + '"' + (value === model ? ' selected' : '') + '>' + title + '</option>').join('') + '</select>' :
    '<input' + attr + ' type="number" min="' + min + '" max="' + max + '" value="' + e(value) + '" required>';
  return '<label for="' + e(prefix + name) + '">' + label + input + '</label>';
}

function settingsFields(config, reduced = state.reduced) {
  $('settings-fields').innerHTML = '<div class="config-grid">' + Object.keys(fields).map(name => field(name, config)).join('') +
    '<label class="checkbox-field full-field"><input name="reduced" type="checkbox"' + (reduced ? ' checked' : '') + '>Reduce pipeline motion</label>' +
    '</div>';
}

function formConfig(form, basis, names) {
  const data = new FormData(form);
  const config = { ...basis };
  for (const name of names) if (data.has(name)) config[name] = name === 'predictor' ? data.get(name) : Number(data.get(name));
  return config;
}

function edit(source) {
  stop();
  $('assembly').value = source;
  $('assembly-error').hidden = true;
  $('editor-dialog').showModal();
}

const comparisonFields = ['issueWidth', 'robSize', 'aluLatency', 'mulLatency', 'hitLatency', 'missLatency', 'predictor'];
const runName = index => 'Run ' + (index === 0 ? 'A' : 'B');

function runSummary(trace, label, experimentStats) {
  const snapshot = last(trace);
  const m = snapshot.metrics;
  const stats = experimentStats ?? [
    ['Cycles', snapshot.cycle], ['Retired', m.retired], ['IPC', ipc(snapshot).toFixed(2)], ['Stall cycles', m.stallCycles],
    ['Branch accuracy', m.branches ? Math.round(m.correct / m.branches * 100) + '%' : '—'],
    ['Cache misses', m.cacheMisses], ['Squashed', m.squashed],
    ['Interpreter', trace.verified ? 'Verified' : trace.outcome === 'cycle-limit' ? 'Cycle limit' : trace.outcome],
  ];
  return '<div class="run-summary"><h3>' + e(label) + '</h3><div class="compare-summary' + (experimentStats ? ' experiment-stats' : '') + '">' +
    stats.map(([title, value]) => '<div class="compare-stat"><span>' + e(title) + '</span><strong>' + e(value) + '</strong></div>').join('') +
    '</div></div>';
}

function signals(snapshot) {
  if (!snapshot) return '';
  const events = snapshot.events.filter(event => ['issue','retire','branch-miss','cache-hit','cache-miss','squash','fault'].includes(event.type));
  return events.map(event => {
    const d = snapshot.instructions.find(item => item.id === event.id);
    return [event.type, d?.pc, d?.op, event.type.startsWith('cache-') || event.type === 'squash' ? event.detail : ''].join('/');
  }).join(' ');
}

function divergence(a, b) {
  const count = Math.max(a.snapshots.length, b.snapshots.length);
  for (let cycle = 1; cycle < count; cycle++) {
    const left = a.snapshots[cycle];
    const right = b.snapshots[cycle];
    if (!left || !right) return { cycle, summary: 'Only one run still has a snapshot at cycle ' + cycle + '.' };
    if (signals(left) !== signals(right)) {
      return { cycle, summary: 'The runs first differ in their issue, retirement, memory, or recovery activity at cycle ' + cycle + '.' };
    }
  }
  return { cycle: 0, summary: 'Both timelines record identical issue, retirement, memory, and recovery activity.' };
}

const timelineKinds = [
  ['branch-miss', 'branch', 'Branch miss'], ['cache-miss', 'memory', 'Cache miss'], ['retire', 'retired', 'Retirement'],
];

function comparisonEvents(snapshot) {
  const waiting = snapshot.instructions.filter(instruction => instruction.wait &&
    !snapshot.events.some(event => event.type === 'stall' && event.id === instruction.id));
  if (!snapshot.events.length && !waiting.length) return '<p class="empty-panel">No new events in this cycle.</p>';
  const labels = {
    predict: 'Prediction', issue: 'Issued', stall: 'Waiting', forward: 'Value ready',
    retire: 'Retired', 'branch-hit': 'Correct guess', 'branch-miss': 'Wrong guess',
    'cache-hit': 'Cache hit', 'cache-miss': 'Cache miss', squash: 'Squashed', fault: 'Fault',
  };
  const events = [...snapshot.events, ...waiting.map(instruction => ({
    type: 'stall', id: instruction.id, detail: instruction.wait,
  }))];
  return '<ul class="comparison-events">' + events.map(event => {
    const instruction = snapshot.instructions.find(item => item.id === event.id);
    return '<li><div class="comparison-event-title"><span class="event-kind">' + e(labels[event.type] ?? event.type) + '</span>' +
      (instruction ? '<code>' + syntax(instruction.text) + '</code>' : '') + '</div><p>' + e(event.detail) + '</p></li>';
  }).join('') + '</ul>';
}

function comparisonResult(container, traces, labels, lesson) {
  const [a, b] = traces;
  const limit = Math.max(last(a).cycle, last(b).cycle);
  const split = lesson ? null : divergence(a, b);
  const moments = lesson?.moments.filter(moment => Number.isInteger(moment.cycle)) ?? [];
  const selected = moments[0]?.cycle ?? split?.cycle ?? 0;
  container.innerHTML = '<section class="panel result-panel"><div class="panel-header"><div class="panel-heading">' +
    '<span class="panel-icon accent-icon">' + icon('activity') + '</span><div><h2>Timeline comparison</h2><p>' +
    (lesson ? 'Choose a key moment or select a cycle to see events from both runs.' :
      split.cycle ? 'First activity difference at cycle ' + split.cycle : 'No difference in recorded activity') +
    '</p></div></div></div><div class="result-content">' +
    '<p class="' + (lesson ? 'experiment-takeaway' : 'compare-copy') + '">' + e(lesson?.takeaway ?? split.summary) + '</p>' +
    '<div class="compare-grid comparison-runs">' + traces.map((trace, index) =>
      runSummary(trace, labels[index], lesson?.stats[index])).join('') + '</div>' +
    (moments.length ? '<div class="experiment-moments" role="group" aria-label="Key moments">' +
      moments.map(({ cycle, title }) => '<button type="button" class="button" data-moment="' + cycle +
        '"><span class="moment-cycle">Cycle ' + cycle + '</span>' + e(title) + '</button>').join('') +
      '</div><p class="moment-detail" aria-live="polite"></p>' : '') +
    '<div class="timeline-legend">' + timelineKinds.map(([, tone, label]) =>
      '<span><i class="' + tone + '"></i>' + label + '</span>').join('') + '</div>' +
    '<div class="trace" aria-label="Select a cycle to inspect its events">' + traces.map((trace, run) =>
      '<div class="trace-line"><span class="trace-label">' + runName(run) + '</span>' +
      trace.snapshots.map(snapshot => {
        const kind = timelineKinds.find(([type]) => snapshot.events.some(event => event.type === type));
        const label = runName(run) + ', cycle ' + snapshot.cycle + (kind ? ' · ' + kind[2] : '');
        return '<button type="button" class="trace-cell ' + (kind?.[1] ?? '') +
          '" data-trace-cycle="' + snapshot.cycle + '" aria-label="' + label + '" title="' + label +
          '">' + snapshot.cycle + '</button>';
      }).join('') + '</div>').join('') + '</div>' +
    '<div class="scrub-control compare-scrub"><input type="range" min="0" max="' + limit +
    '" value="' + selected + '" aria-label="Comparison cycle"><div class="scrub-labels"><span>Selected cycle <strong></strong></span></div></div>' +
    '<div class="timeline-details"></div></div></section>';
  const scrub = container.querySelector('input[type="range"]');
  const trace = container.querySelector('.trace');
  const cycleButtons = [...trace.querySelectorAll('[data-trace-cycle]')];
  const momentButtons = [...container.querySelectorAll('[data-moment]')];
  const detail = container.querySelector('.moment-detail');
  const update = cycle => {
    container.querySelector('.compare-scrub strong').textContent = pad(cycle);
    scrub.value = cycle;
    scrub.style.setProperty('--progress', (limit ? cycle / limit * 100 : 0) + '%');
    let selectedButton;
    for (const button of cycleButtons) {
      const active = Number(button.dataset.traceCycle) === cycle;
      button.classList.toggle('selected', active);
      button.setAttribute('aria-pressed', active);
      if (active && !selectedButton) selectedButton = button;
    }
    if (selectedButton) {
      const frame = trace.getBoundingClientRect();
      const cell = selectedButton.getBoundingClientRect();
      if (cell.left < frame.left + 49 || cell.right > frame.right) {
        trace.scrollLeft += cell.left - frame.left - trace.clientWidth / 2;
      }
    }
    for (const button of momentButtons) button.setAttribute('aria-pressed', Number(button.dataset.moment) === cycle);
    if (detail) {
      detail.textContent = moments.find(moment => moment.cycle === cycle)?.detail ?? '';
      detail.hidden = !detail.textContent;
    }
    container.querySelector('.timeline-details').innerHTML = traces.map((run, index) => {
      const snapshot = run.snapshots[cycle];
      return '<section class="timeline-run"><h3>' + e(labels[index]) + ' · cycle ' + cycle + '</h3>' +
        (snapshot ? comparisonEvents(snapshot) : '<p class="empty-panel">This run ended at cycle ' + last(run).cycle + '.</p>') + '</section>';
    }).join('');
  };
  scrub.addEventListener('input', () => update(Number(scrub.value)));
  cycleButtons.forEach(button => button.addEventListener('click', () => update(Number(button.dataset.traceCycle))));
  momentButtons.forEach(button => button.addEventListener('click', () => update(Number(button.dataset.moment))));
  update(selected);
}

function renderCompare() {
  const container = $('compare-view');
  const sample = state.sample;
  if (!sample) {
    container.innerHTML = '<div class="page-heading"><div><h1 id="compare-title">Compare runs</h1>' +
      '<p>Load a sample program to create two traces.</p></div></div>';
    return;
  }
  const runs = state.compareRuns?.sample === sample ? state.compareRuns : null;
  const base = runs?.configs[0] ?? state.config;
  const alternate = runs?.configs[1] ?? { ...state.config, issueWidth: state.config.issueWidth === 1 ? 2 : 1 };
  container.innerHTML = '<div class="page-heading"><div><h1 id="compare-title">Compare runs</h1>' +
    '<p>Find where two configurations change the timeline for the same program.</p></div>' +
    '<a href="#simulation" class="button">' + icon('grid') + 'Back to simulator</a></div>' +
    '<section class="panel compare-header"><h2>' + e(sample.title) + '</h2><p class="compare-copy">' +
    e(sample.file) + ' · Both runs start with empty memory and a cold cache.</p></section>' +
    '<form id="compare-form"><div class="compare-grid">' + [base, alternate].map((config, index) =>
      '<section class="panel run-panel"><h2>Run ' + (index === 0 ? 'A' : 'B') + '</h2>' +
      '<div class="config-grid">' + comparisonFields.map(name => field(name, config, 'run' + index + '-')
        .replace('name="' + name + '"', 'name="run' + index + '-' + name + '"')).join('') + '</div></section>').join('') +
    '</div><div class="compare-controls"><span class="muted mono">' + e(sample.file) +
    '</span><button type="submit" class="button button-primary">' + icon('compare') + 'Run comparison</button></div></form>' +
    '<div id="compare-result" class="comparison-output"></div>';
  const result = $('compare-result');
  if (runs?.traces) comparisonResult(result, runs.traces, ['Run A', 'Run B']);
  $('compare-form').addEventListener('submit', async event => {
    event.preventDefault();
    const request = ++state.comparisonRequest;
    const data = new FormData(event.currentTarget);
    const configs = [base, alternate].map((config, index) => ({
      ...config, ...Object.fromEntries(comparisonFields.map(name => {
        const value = data.get('run' + index + '-' + name);
        return [name, name === 'predictor' ? value : Number(value)];
      })),
    }));
    const submit = event.currentTarget.querySelector('button[type="submit"]');
    submit.disabled = true;
    result.innerHTML = '<p class="empty-panel">Generating both traces…</p>';
    try {
      const traces = await Promise.all(configs.map(config => requestTrace(sample.source, config)));
      if (request !== state.comparisonRequest) return;
      state.compareRuns = { sample, configs, traces };
      comparisonResult(result, traces, ['Run A', 'Run B']);
    } catch (error) {
      result.innerHTML = '<p class="form-error" role="alert">' + e(error.message) + '</p>';
    } finally {
      submit.disabled = false;
    }
  });
}

function analysisSource(sample, findings) {
  const highlighted = new Set(findings.flatMap(finding => [finding.instruction.line, ...(finding.relatedLines ?? [])]));
  return '<section class="panel analysis-source"><div class="panel-header"><div class="panel-heading">' +
    '<span class="panel-icon">' + icon('code') + '</span><h2>Your assembly</h2></div>' +
    '<button class="button button-small" id="analysis-edit" type="button">' + icon('pencil', 14) + 'Edit program</button></div>' +
    '<pre tabindex="0" aria-label="' + e(sample.file) + '"><code>' +
    sample.source.replace(/\r/g, '').replace(/\n$/, '').split('\n').map((text, i) =>
      '<span class="analysis-code-line' + (highlighted.has(i + 1) ? ' highlighted' : '') + '">' +
      '<span class="line-num" aria-hidden="true">' + pad(i + 1) + '</span>' + syntax(text) + '</span>').join('\n') +
    '</code></pre></section>';
}

const predictorNames = { adaptive: 'Adaptive', taken: 'Always taken', 'not-taken': 'Always not taken' };
const settingValue = (experiment, value) => (predictorNames[value] ?? value) + experiment.unit;

function renderAnalysis() {
  const page = $('analysis-view');
  const { sample, trace } = state;
  const heading = '<div class="page-heading"><div><h1 id="analysis-title">Analyze my program</h1>' +
    '<p>See what held up your code, then test one change on the same assembly.</p></div></div>';
  if (sample?.id !== 'custom' || !trace) {
    page.innerHTML = heading + '<section class="panel analysis-empty"><span class="panel-icon accent-icon">' + icon('code') +
      '</span><h2>Start with your assembly</h2><p>Paste or write a program. Once it assembles, you’ll see what waited, why it waited, and a suggested experiment when the trace supports one.</p>' +
      '<button class="button button-primary" data-analysis-editor type="button">' + icon('plus', 14) + 'Enter my assembly</button></section>';
    return;
  }
  const { findings, experiment } = analyzeTrace(trace);
  const end = last(trace);
  const outcomes = { halted: 'Program completed', fault: 'Program fault', 'cycle-limit': 'Cycle limit reached' };
  page.innerHTML = heading +
    '<section class="panel analysis-overview" aria-label="Run summary"><div><h2>' + outcomes[trace.outcome] + '</h2>' +
    '<p>' + (trace.verified ? 'Final state verified against the in-order interpreter.' : 'Showing evidence from the cycles recorded so far.') +
    '</p></div><dl>' +
    [['Simulated cycles', end.cycle], ['Retired instructions', end.metrics.retired], ['Cycles with a wait', end.metrics.stallCycles]]
      .map(([label, value]) => '<div><dt>' + label + '</dt><dd>' + value + '</dd></div>').join('') + '</dl></section>' +
    '<div class="analysis-layout"><div class="analysis-main"><section class="panel analysis-findings"><div class="panel-header">' +
    '<div class="panel-heading"><span class="panel-icon">' + icon('scan') + '</span><h2>What the trace shows</h2></div></div>' +
    (findings.length ? findings.map(finding => {
      const d = finding.instruction;
      return '<article class="analysis-finding"><span class="panel-icon">' + icon(finding.icon, 15) +
        '</span><div><span class="analysis-kind">' + e(finding.kind) + '</span><h3>' + e(finding.title) +
        '</h3><p>' + e(finding.detail) + '</p><code>' + syntax(d.text) + '</code>' +
        '<button type="button" class="button button-small analysis-inspect" data-inspect-cycle="' + finding.cycle +
        '" data-inspect-instruction="' + d.id + '">Inspect cycle ' + finding.cycle + ' ' + icon('arrow', 13) + '</button></div></article>';
    }).join('') : '<p class="analysis-no-findings">This trace recorded no operand wait, cache miss, branch redirect, or pipeline bottleneck to highlight.</p>') +
    '</section>' +
    (experiment ? '<section class="panel analysis-experiment"><div class="panel-heading"><span class="panel-icon accent-icon">' +
      icon('compare') + '</span><div><h2>' + e(experiment.action) + '</h2><p>' + e(experiment.reason) + '</p></div></div>' +
      '<dl class="experiment-settings"><div><dt>Run A · Your settings</dt><dd>' + e(settingValue(experiment, experiment.before)) +
      '</dd></div><div><dt>Run B · ' + e(experiment.label) + '</dt><dd>' + e(settingValue(experiment, experiment.after)) +
      '</dd></div></dl><div class="experiment-action"><p>Same assembly in both runs. One setting changes.</p>' +
      '<button class="button button-primary" id="run-experiment" type="button">' + icon('play', 14) + 'Run comparison</button></div>' +
      '<p id="experiment-status" role="status" hidden></p></section>' :
      '<p class="analysis-no-experiment">' + (trace.outcome === 'fault' ?
        'Fix the fault in your assembly to get an experiment on a completed run.' :
        'The selected settings and this trace don’t point to a targeted experiment. You can still choose a setting in Compare runs.') + '</p>') +
    '</div>' + analysisSource(sample, findings) + '</div><div id="analysis-comparison" class="comparison-output"></div>';

  $('analysis-edit').addEventListener('click', () => edit(sample.source));
  if (experiment) {
    const result = $('analysis-comparison');
    const button = $('run-experiment');
    if (state.analysisRun?.base === trace) renderExperimentResult(result, trace, state.analysisRun.alternate, experiment);
    button.addEventListener('click', async () => {
      const request = ++state.comparisonRequest;
      const status = $('experiment-status');
      button.disabled = true;
      status.hidden = false;
      status.textContent = 'Running your assembly with the new setting…';
      try {
        const alternate = await requestTrace(sample.source, { ...state.config, [experiment.field]: experiment.after });
        if (request !== state.comparisonRequest || state.trace !== trace) return;
        state.analysisRun = { base: trace, alternate };
        renderExperimentResult(result, trace, alternate, experiment);
        status.hidden = true;
        result.querySelector('h2').focus();
      } catch (error) {
        if (request === state.comparisonRequest) status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });
  }
}

function renderExperimentResult(container, a, b, experiment) {
  const first = last(a);
  const second = last(b);
  const delta = second.cycle - first.cycle;
  const split = divergence(a, b);
  const completed = a.outcome === 'halted' && b.outcome === 'halted';
  const timing = completed
    ? delta === 0 ? 'Both runs finished in ' + first.cycle + ' cycles. This change had no effect on total runtime.' :
      'Run B finished ' + Math.abs(delta) + (Math.abs(delta) === 1 ? ' cycle ' : ' cycles ') + (delta < 0 ? 'sooner.' : 'later.')
    : 'At least one run did not finish normally. Compare the recorded cycles and outcomes.';
  const firstDifference = split.cycle ? ' The first recorded difference is at cycle ' + split.cycle + '.' :
    ' The recorded activity matched across both runs.';
  let consumerTiming = '';
  if (experiment.consumer?.stage === 'Retire') {
    const peers = trace => trace.snapshots.flatMap(snapshot => snapshot.instructions
      .filter(d => d.stage === 'Retire' && d.pc === experiment.consumer.pc));
    const iteration = peers(a).findIndex(d => d.id === experiment.consumer.id);
    const other = peers(b)[iteration];
    if (other) {
      consumerTiming = ' The dependent ' + other.op + ' on line ' + other.line + ' issued ' +
        (other.issued === experiment.consumer.issued ? 'at cycle ' + other.issued + ' in both runs.' :
          'at cycle ' + experiment.consumer.issued + ' in Run A and cycle ' + other.issued + ' in Run B.');
    }
  }
  const moments = [{ cycle: experiment.cycle, title: 'Original evidence',
    detail: 'This is the cycle that prompted the experiment in Run A.' }];
  if (split.cycle && split.cycle !== experiment.cycle) {
    moments.push({ cycle: split.cycle, title: 'First recorded difference', detail: split.summary });
  }
  if (experiment.consumer?.issued >= 0 && !moments.some(moment => moment.cycle === experiment.consumer.issued)) {
    moments.push({ cycle: experiment.consumer.issued, title: 'Dependent instruction issues in Run A',
      detail: 'Line ' + experiment.consumer.line + ' can start once its load result is available. Compare its timing in Run B.' });
  }
  comparisonResult(container, [a, b], ['Run A · ' + settingValue(experiment, experiment.before),
    'Run B · ' + settingValue(experiment, experiment.after)], {
    takeaway: timing + consumerTiming + firstDifference,
    moments,
    stats: [a, b].map(run => [['Simulated cycles', last(run).cycle],
      ['Instructions retired', last(run).metrics.retired], ['Outcome', run.outcome === 'halted' ? 'Completed' :
        run.outcome === 'fault' ? 'Fault' : 'Cycle limit']]),
  });
  container.querySelector('h2').tabIndex = -1;
}

function renderGuide() {
  const rows = [
    ['MOV Rd, imm', 'Write a 32-bit immediate to Rd'],
    ['ADD Rd, Ra, Rb', 'Add Ra and Rb'],
    ['ADDI Rd, Ra, imm', 'Add an immediate to Ra'],
    ['SUB Rd, Ra, Rb', 'Subtract Rb from Ra'],
    ['MUL Rd, Ra, Rb', 'Multiply Ra and Rb'],
    ['LD Rd, [Ra + imm]', 'Load a word from memory'],
    ['ST [Ra + imm], Rb', 'Store Rb into memory at retirement'],
    ['BEQ / BNE Ra, Rb, label', 'Branch when the registers are equal or different'],
    ['HALT', 'Stop when HALT reaches the head of the ROB'],
  ];
  $('architecture-view').innerHTML = '<div class="page-heading"><div><h1 id="architecture-title">Model guide</h1>' +
    '<p>Instruction semantics, pipeline behavior, and the limits of the model.</p></div>' +
    '<a class="button" href="/model.md" target="_blank" rel="noopener">' + icon('external') + 'Technical notes</a></div>' +
    '<article class="panel guide"><h2>From assembly to cycle trace</h2>' +
    '<p class="guide-copy">The assembler prepares a bounded program. The core advances deterministically one cycle at a time, ' +
    'and the browser visualizes the snapshots. For each halted program or precise fault, an in-order interpreter verifies the final architectural state.</p>' +
    '<div class="flow" aria-label="Module flow">' + [['terminal','Assembly'], ['code','Parser'], ['chip','C++ core'],
      ['layers','JSON snapshots'], ['grid','Browser']].map(([glyph, text]) => '<span>' + icon(glyph, 14) + text + '</span>').join(icon('arrow', 14)) +
    '</div></article><article class="panel guide"><h2>Instruction reference</h2>' +
    '<p class="guide-copy">Eight 32-bit registers, 64 word addresses, and wrapping integer arithmetic. R0 always reads zero. ' +
    'Use labels for branch targets and a semicolon or # for comments.</p>' +
    '<table class="data-table guide-table"><thead><tr><th scope="col">Syntax</th><th scope="col">Meaning</th></tr></thead><tbody>' +
    rows.map(([syntax, detail]) => '<tr><td class="table-dest">' + e(syntax) + '</td><td>' + e(detail) + '</td></tr>').join('') +
    '</tbody></table></article><article class="panel guide"><h2>Execution and retirement</h2>' +
    '<p class="guide-copy">Renaming separates the architectural register names from their physical producers. The issue queue chooses the oldest work whose operands and functional unit are ready. Writeback makes its result available to consumers in the same cycle.</p>' +
    '<p class="guide-copy">The reorder buffer commits from its head. A mispredicted branch discards younger work and reconstructs the speculative rename map from surviving entries. Stores update memory at retirement.</p></article>' +
    '<article class="panel guide"><h2>Timing assumptions</h2><p class="guide-copy">The model uses one hardware thread, a four-line word cache, and a conservative load policy. ' +
    'It omits instruction caches, virtual memory, pipelined units, and memory disambiguation. Cycle counts come from this model.</p></article>';
}

const pageTitles = { simulation: 'Simulator', compare: 'Compare runs', analysis: 'Analyze my program', compiler: 'C to CycleScope', architecture: 'Model guide' };
function closeNavigation() {
  $('sidebar').classList.remove('open');
  $('nav-backdrop').hidden = true;
  $('mobile-menu').setAttribute('aria-expanded', 'false');
}

function route() {
  const hash = location.hash.slice(1);
  const name = hash === 'studies' ? 'analysis' : hash;
  state.page = Object.hasOwn(pageTitles, name) ? name : 'simulation';
  stop();
  ++state.comparisonRequest;
  for (const page of Object.keys(pageTitles)) $(page + '-view').hidden = page !== state.page;
  $('breadcrumb').textContent = pageTitles[state.page];
  document.querySelectorAll('[data-page]').forEach(link => {
    const active = link.dataset.page === state.page || (link.dataset.page === 'simulation' && state.page === 'compare');
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (state.page === 'compare') renderCompare();
  if (state.page === 'analysis') renderAnalysis();
  if (state.page === 'compiler') mountCycleCompiler($('compiler-view'), {
    run(assembly, title, cSource) {
      location.hash = 'simulation';
      return loadProgram({ id: 'custom', title, file: 'compiled.asm', source: assembly, cSource },
        { ...state.config, cycles: 512 });
    },
    async compare(sources, container, current) {
      const config = { ...state.config, cycles: 512 };
      const traces = await Promise.all(sources.map(source => requestTrace(source, config)));
      if (!current()) return;
      const [off, on] = traces.map(trace => trace.snapshots.at(-1));
      const finished = traces.every(trace => trace.outcome === 'halted');
      const left = off.architecture.registers[7];
      const right = on.architecture.registers[7];
      const difference = on.cycle - off.cycle;
      const timing = difference === 0 ? ' Both runs took ' + off.cycle + ' cycles.' :
        ' Pass on finished ' + Math.abs(difference) + (Math.abs(difference) === 1 ? ' cycle ' : ' cycles ') +
        (difference < 0 ? 'earlier.' : 'later.');
      const split = divergence(...traces);
      const stats = [off, on].map((snapshot, index) => [
        ['Cycles', snapshot.cycle], ['IPC', ipc(snapshot).toFixed(2)],
        ['Stall cycles', snapshot.metrics.stallCycles], ['Cache misses', snapshot.metrics.cacheMisses],
        ['Return R7', traces[index].outcome === 'halted' ? snapshot.architecture.registers[7] : 'Partial run'],
      ]);
      comparisonResult(container, traces, ['Pass off', 'Pass on'], {
        takeaway: finished ? (left === right ? 'Both versions returned ' + left + '.' :
          'Pass off returned ' + left + '. Pass on returned ' + right + '. Their results differed.') + timing :
          'At least one trace is incomplete. Inspect the recorded cycles and events.',
        moments: split.cycle ? [{ cycle: split.cycle, title: 'First recorded difference', detail: split.summary }] : [],
        stats,
      });
    },
  });
  if (state.page === 'architecture') renderGuide();
  closeNavigation();
}

document.querySelectorAll('[data-icon]').forEach(item => { item.innerHTML = icon(item.dataset.icon); });
setTheme(preference('cyclescope-theme'));
document.documentElement.dataset.reduceMotion = state.reduced;
addEventListener('hashchange', route);

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.themeChoice) setTheme(button.dataset.themeChoice);
  if (button.dataset.close) $(button.dataset.close).close();
  if (button.dataset.instruction) {
    state.selected = Number(button.dataset.instruction);
    render();
  }
  if (button.dataset.jump) {
    stop(false);
    stepTo(Number(button.dataset.jump));
  }
  if (button.dataset.queue) {
    state.queueTab = button.dataset.queue;
    renderQueue(now());
  }
  if (button.dataset.machine) {
    state.machineTab = button.dataset.machine;
    renderMachine(now());
  }
  if (button.dataset.sample) {
    const sample = state.samples.find(item => item.id === button.dataset.sample);
    closeNavigation();
    location.hash = 'simulation';
    loadProgram(sample, { ...state.userConfig, ...sample.config });
  }
  if (button.hasAttribute('data-analysis-editor')) edit('');
  if (button.dataset.inspectCycle !== undefined) {
    state.selected = Number(button.dataset.inspectInstruction);
    stepTo(Number(button.dataset.inspectCycle), false);
    location.hash = 'simulation';
  }
});

$('run').addEventListener('click', play);
$('reset').addEventListener('click', () => { stop(false); stepTo(0, false); });
$('step-back').addEventListener('click', () => { stop(false); stepTo(state.index - 1); });
$('step-next').addEventListener('click', () => { stop(false); stepTo(state.index + 1); });
$('scrubber').addEventListener('input', event => { stop(false); stepTo(Number(event.target.value), false); });
$('speed').addEventListener('change', event => {
  state.speed = Number(event.target.value);
  if (state.playing) { stop(false); play(); }
});
$('open-compare').addEventListener('click', () => { location.hash = 'compare'; });
$('open-settings').addEventListener('click', () => {
  stop();
  settingsFields(state.config);
  $('settings-dialog').showModal();
});
$('default-settings').addEventListener('click', () => settingsFields(defaults, false));
$('settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!state.sample) return;
  const form = event.currentTarget;
  const config = formConfig(form, defaults, Object.keys(fields));
  if (config.hitLatency > config.missLatency) return showToast('Cache miss latency must be at least the hit latency.');
  state.reduced = form.elements.reduced.checked;
  document.documentElement.dataset.reduceMotion = state.reduced;
  preference('cyclescope-motion', String(state.reduced));
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  const success = await loadProgram(state.sample, config);
  submit.disabled = false;
  if (success) state.userConfig = config;
  if (success && $('settings-dialog').open) {
    $('settings-dialog').close();
    if (state.page === 'compare') { state.compareRuns = null; renderCompare(); }
  }
});
$('keyboard').addEventListener('click', () => { stop(); $('keyboard-dialog').showModal(); });
$('edit-source').addEventListener('click', () => edit(state.sample?.source ?? 'HALT\n'));
$('new-program').addEventListener('click', () => edit('MOV  R1, 3\nADDI R2, R1, 1\nHALT\n'));
$('assembly-guide').addEventListener('click', () => $('editor-dialog').close());
$('editor-form').addEventListener('submit', async event => {
  event.preventDefault();
  const source = $('assembly').value;
  $('assembly-error').hidden = true;
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  const destination = state.page === 'analysis' ? 'analysis' : 'simulation';
  const success = await loadProgram({ id: 'custom', title: 'Custom program', file: 'custom.asm', source }, state.config, 0, true);
  submit.disabled = false;
  if (success) {
    $('editor-dialog').close();
    location.hash = destination;
  }
});
$('mobile-menu').addEventListener('click', () => {
  const open = $('sidebar').classList.toggle('open');
  $('nav-backdrop').hidden = !open;
  $('mobile-menu').setAttribute('aria-expanded', open);
  if (open) $('sidebar').querySelector('a').focus();
});
$('nav-backdrop').addEventListener('click', () => {
  closeNavigation();
  $('mobile-menu').focus();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('sidebar').classList.contains('open')) {
    closeNavigation();
    $('mobile-menu').focus();
  }
  if (state.page !== 'simulation' || document.querySelector('dialog[open]') ||
      event.altKey || event.metaKey || event.ctrlKey ||
      event.target.closest('input, textarea, select, [contenteditable]')) return;
  if (event.key === ' ' && !event.target.closest('button, a')) {
    event.preventDefault();
    play();
  }
  if (['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) {
    event.preventDefault();
    stop(false);
    stepTo(event.key === 'Home' ? 0 : state.index + (event.key === 'ArrowLeft' ? -1 : 1));
  }
});

render();
route();
try {
  const response = await fetch('/api/samples');
  if (!response.ok) throw new Error('Unable to load sample programs.');
  state.samples = await response.json();
  renderPresets();
  if (!state.request) await loadProgram(state.samples[0], defaults, 8);
  if (state.page === 'analysis') renderAnalysis();
  if (state.page === 'compare') renderCompare();
} catch (error) {
  state.loading = false;
  state.error = error.message;
  $('engine-status').className = 'engine-status offline';
  render();
  showToast(error.message);
}
