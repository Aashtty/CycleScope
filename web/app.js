import { icon } from './icons.js';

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
  compareRuns: null, comparisonRequest: 0, study: null, reduced: preference('cyclescope-motion') === 'true',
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
    state.sample = sample;
    state.config = { ...config };
    state.index = Math.min(initialCycle, trace.snapshots.length - 1);
    state.selected = trace.snapshots[state.index].instructions.find(d => d.op === 'MUL')?.id ?? null;
    state.loading = false;
    $('engine-status').className = 'engine-status online';
    renderPresets();
    render();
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
  paint($('inspector'), headline + '<div class="inspector-info">' + kv('Functional unit', d.unit) +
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
const studies = [
  {
    id: 'dependencies', title: 'Dependencies', glyph: 'link',
    question: 'Can two chains finish the same sum sooner?',
    purpose: 'Both programs add the numbers 1 through 7 and put 28 in R7. Each run uses the same core settings.',
    runs: [
      {
        sampleId: 'dependencies', label: 'Serial sum', setting: 'Default core settings',
        explanation: 'Each ADDI reads the previous sum. The next addition has to wait for that result.',
        focusLines: [3, 4],
      },
      {
        sampleId: 'split', label: 'Two independent chains', setting: 'Same core settings as Run A',
        explanation: 'One chain adds 1 + 3 + 5, the other adds 2 + 4 + 6. The last two adds combine those sums and add 7.',
        focusLines: [2, 3, 8, 9],
      },
    ],
  },
  {
    id: 'branch', title: 'Branch prediction', glyph: 'branch',
    question: 'What happens when the CPU guesses the wrong path?',
    purpose: 'Both runs count down from five and add two on every trip through the loop. Only the branch predictor changes.',
    focusLines: [5, 6, 7],
    reading: [
      ['R1 counts down', 'The loop starts at five and subtracts one on every trip.'],
      ['BNE decides where to fetch', 'It jumps back while R1 differs from zero. The branch is taken four times, then exits.'],
      ['R3 holds the answer', 'The instruction after the loop copies R2 to R3, giving 10.'],
    ],
    runs: [
      {
        sampleId: 'branch', label: 'Predict that the loop continues', setting: 'Predictor · Always taken',
        explanation: 'The core fetches from the loop label before BNE finishes.',
        overrides: { predictor: 'taken' },
      },
      {
        sampleId: 'branch', label: 'Predict that the loop exits', setting: 'Predictor · Always not taken',
        explanation: 'The core fetches the instruction immediately after BNE before the branch finishes.',
        overrides: { predictor: 'not-taken' },
      },
    ],
  },
  {
    id: 'memory', title: 'Memory latency', glyph: 'database',
    question: 'What can run while a load is waiting?',
    purpose: 'Both runs read word 12 from a cold cache and do some arithmetic. Only the time to service a cache miss changes.',
    focusLines: [2, 4, 5, 6],
    reading: [
      ['LD reads word 12 into R1', 'The memory starts at zero, so the load eventually returns 0.'],
      ['MUL and ADDI form a separate chain', 'They compute 3 × 3 + 1 from R2 and R3 without reading R1.'],
      ['The final ADD joins the two paths', 'It reads R1 and R4, so R5 gets 0 + 10 once both are ready.'],
    ],
    runs: [
      {
        sampleId: 'load-overlap', label: 'Shorter cache miss', setting: 'Miss latency · 8 cycles',
        explanation: 'The load creates the same dependency as in Run B, with a shorter wait.',
        overrides: { missLatency: 8 },
      },
      {
        sampleId: 'load-overlap', label: 'Longer cache miss', setting: 'Miss latency · 16 cycles',
        explanation: 'The load takes eight extra cycles. Watch which instructions still issue on time.',
        overrides: { missLatency: 16 },
      },
    ],
  },
];

const runName = index => 'Run ' + (index === 0 ? 'A' : 'B');

function runSummary(trace, label, studyStats) {
  const snapshot = last(trace);
  const m = snapshot.metrics;
  const stats = studyStats ?? [
    ['Cycles', snapshot.cycle], ['Retired', m.retired], ['IPC', ipc(snapshot).toFixed(2)], ['Stall cycles', m.stallCycles],
    ['Branch accuracy', m.branches ? Math.round(m.correct / m.branches * 100) + '%' : '—'],
    ['Cache misses', m.cacheMisses], ['Squashed', m.squashed],
    ['Interpreter', trace.verified ? 'Verified' : trace.outcome === 'cycle-limit' ? 'Cycle limit' : trace.outcome],
  ];
  return '<div class="run-summary"><h3>' + e(label) + '</h3><div class="compare-summary' + (studyStats ? ' study-stats' : '') + '">' +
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

function firstEventCycle(trace, type, op = null) {
  return trace.snapshots.find(snapshot => snapshot.events.some(event =>
    event.type === type && (!op || snapshot.instructions.some(d => d.id === event.id && d.op === op))
  ))?.cycle;
}

function studyEvidence(id, traces) {
  const [a, b] = traces;
  const ends = traces.map(last);
  const [one, two] = ends;
  const durations = 'Run A finishes in ' + one.cycle + ' cycles. Run B finishes in ' + two.cycle + ' cycles.';
  if (id === 'dependencies') {
    const pair = b.snapshots.find(snapshot => snapshot.events.filter(event => event.type === 'issue').length > 1);
    return {
      takeaway: durations + ' Both produce R7 = ' + one.architecture.registers[7] +
        '. The two chains can overlap because neither needs the other’s partial sum.',
      stats: ends.map(snapshot => [
        ['Simulated cycles', snapshot.cycle], ['Final R7', snapshot.architecture.registers[7]], ['Instructions retired', snapshot.metrics.retired],
      ]),
      moments: [
        { cycle: pair?.cycle, title: 'Run B starts both chains', detail: 'Run B issues both starting MOV instructions together. Run A has one starting MOV.' },
        { cycle: two.cycle, title: 'Run B finishes', detail: 'Its HALT retires while Run A is still working through the serial sum.' },
      ],
    };
  }
  if (id === 'branch') {
    return {
      takeaway: durations + ' Both produce R3 = ' + one.architecture.registers[3] +
        '. Run A guesses most loop trips correctly, so fetch can keep working on the next iteration.',
      stats: ends.map(snapshot => [
        ['Simulated cycles', snapshot.cycle], ['Correct predictions', snapshot.metrics.correct + ' / ' + snapshot.metrics.branches],
        ['Final R3', snapshot.architecture.registers[3]],
      ]),
      moments: [
        { cycle: firstEventCycle(b, 'branch-miss'), title: 'Run B guesses the first branch wrong', detail: 'BNE jumps back. The core discards the work it fetched after the loop and redirects fetch.' },
        { cycle: firstEventCycle(a, 'branch-miss'), title: 'Run A guesses the loop exit wrong', detail: 'The counter reaches zero. The core discards later speculative loop iterations and fetches the exit path.' },
      ],
    };
  }
  const consumers = traces.map(trace => firstEventCycle(trace, 'issue', 'ADD'));
  return {
    takeaway: durations + ' Both produce R5 = ' + one.architecture.registers[5] +
      '. The independent multiply issues on time in both runs. The final add waits longer in Run B for the value from memory.',
    stats: ends.map((snapshot, index) => [
      ['Simulated cycles', snapshot.cycle], ['Final ADD issues', 'Cycle ' + consumers[index]], ['Final R5', snapshot.architecture.registers[5]],
    ]),
    moments: [
      { cycle: firstEventCycle(a, 'issue', 'MUL'), title: 'Both runs issue MUL during the miss', detail: 'The multiply reads R2, which is ready. The load is still working on R1.' },
      { cycle: consumers[0], title: 'Run A can issue the final ADD', detail: 'The 8-cycle miss has written back R1. In Run B, the add still needs that operand.' },
      { cycle: consumers[1], title: 'Run B can issue the final ADD', detail: 'The longer miss has now written back R1, so the same dependent add can issue.' },
    ],
  };
}

const timelineKinds = [
  ['branch-miss', 'branch', 'Branch miss'], ['cache-miss', 'memory', 'Cache miss'], ['retire', 'retired', 'Retirement'],
];

function comparisonEvents(snapshot) {
  if (!snapshot.events.length) return '<p class="empty-panel">No new events in this cycle.</p>';
  const labels = {
    predict: 'Prediction', issue: 'Issued', stall: 'Waiting', forward: 'Value ready',
    retire: 'Retired', 'branch-hit': 'Correct guess', 'branch-miss': 'Wrong guess',
    'cache-hit': 'Cache hit', 'cache-miss': 'Cache miss', squash: 'Squashed', fault: 'Fault',
  };
  return '<ul class="comparison-events">' + snapshot.events.map(event => {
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
    '<p class="' + (lesson ? 'study-takeaway' : 'compare-copy') + '">' + e(lesson?.takeaway ?? split.summary) + '</p>' +
    '<div class="compare-grid comparison-runs">' + traces.map((trace, index) =>
      runSummary(trace, labels[index], lesson?.stats[index])).join('') + '</div>' +
    (moments.length ? '<div class="study-moments" role="group" aria-label="Key moments">' +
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

function studyRunSetup(study) {
  return study.runs.map(run => ({
    ...run,
    sample: state.samples.find(sample => sample.id === run.sampleId),
    config: { ...defaults, ...run.overrides },
  }));
}

function studySource(sample, focusLines = [], shared = false) {
  const lines = sample.source.replace(/\r/g, '').replace(/\n$/, '').split('\n');
  return '<div class="study-source"><div class="study-source-header">' + icon('code', 15) +
    (shared ? '<strong>Shared assembly</strong>' : '') + '<span class="mono">' + e(sample.file) + '</span></div>' +
    '<pre tabindex="0" aria-label="' + e(sample.file) + ' assembly"><code>' + lines.map((line, index) =>
      '<span class="study-code-line' + (focusLines.includes(index + 1) ? ' highlighted' : '') + '">' +
      '<span class="line-num" aria-hidden="true">' + pad(index + 1) + '</span>' + syntax(line) + '</span>').join('\n') +
    '</code></pre></div>';
}

function studySetup(study, runs) {
  const shared = runs[0].sampleId === runs[1].sampleId;
  return '<article class="panel study-setup"><header class="study-intro"><h2>' + e(study.question) + '</h2><p>' +
    e(study.purpose) + '</p></header><div class="study-runs">' + runs.map((run, index) =>
      '<section class="study-run study-run-' + index + '"><div class="study-run-body"><div class="study-run-heading">' +
      '<span class="study-run-label">' + runName(index) + '</span><h3>' + e(run.label) + '</h3></div>' +
      '<div class="study-setting">' + e(run.setting) + '</div><p>' + e(run.explanation) + '</p></div>' +
      (shared ? '' : studySource(run.sample, run.focusLines)) +
      '<div class="study-run-actions"><button type="button" class="button button-small" data-open-study-run="' +
      index + '">Open ' + runName(index) + ' in simulator ' + icon('arrow', 13) + '</button></div></section>').join('') +
    '</div>' + (shared ? '<div class="study-shared">' + studySource(runs[0].sample, study.focusLines, true) +
      '<section class="study-reading"><h3>Read the program</h3><dl>' + study.reading.map(([label, explanation]) =>
        '<div><dt>' + e(label) + '</dt><dd>' + e(explanation) + '</dd></div>').join('') + '</dl></section></div>' : '') +
    '</article>';
}

function renderStudies() {
  $('studies-view').innerHTML = '<div class="page-heading"><div><h1 id="studies-title">Case studies</h1>' +
    '<p>Read the assembly, see what changes between runs, and explore the cycles that explain the result.</p></div></div>' +
    '<div class="study-grid" role="group" aria-label="Case study topics">' + studies.map(study =>
      '<button class="panel study-card" type="button" data-study="' + study.id +
      '" aria-controls="study-result" aria-pressed="' + (state.study === study.id) + '">' +
      '<span class="panel-icon accent-icon">' + icon(study.glyph) + '</span><span><strong>' + e(study.title) + '</strong><span>' +
      e(study.question) + '</span></span></button>').join('') +
    '</div><div id="study-result" class="comparison-output"></div>';
  loadStudy(studies.find(study => study.id === state.study) ?? studies[0]);
}

async function loadStudy(study) {
  const output = $('study-result');
  state.study = study.id;
  document.querySelectorAll('[data-study]').forEach(button => button.setAttribute('aria-pressed', button.dataset.study === study.id));
  const request = ++state.comparisonRequest;
  if (!state.samples.length) {
    output.innerHTML = '<p class="empty-panel" role="status">Loading case study programs…</p>';
    return;
  }
  const runs = studyRunSetup(study);
  if (runs.some(run => !run.sample)) {
    output.innerHTML = '<p class="empty-panel" role="alert">A program for this case study is unavailable.</p>';
    return;
  }
  output.innerHTML = studySetup(study, runs) +
    '<div class="comparison-output" id="study-timeline"><p class="empty-panel" role="status">Running both programs…</p></div>';
  const timeline = $('study-timeline');
  try {
    const traces = await Promise.all(runs.map(run => requestTrace(run.sample.source, run.config)));
    if (request !== state.comparisonRequest) return;
    comparisonResult(timeline, traces, runs.map((run, index) => runName(index) + ' · ' + run.label),
      studyEvidence(study.id, traces));
  } catch (error) {
    if (request === state.comparisonRequest) timeline.innerHTML = '<p class="form-error" role="alert">' + e(error.message) + '</p>';
  }
}

function openStudyRun(index) {
  const study = studies.find(study => study.id === state.study);
  const run = studyRunSetup(study)[index];
  location.hash = 'simulation';
  loadProgram(run.sample, run.config);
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

const pageTitles = { simulation: 'Simulator', compare: 'Compare runs', studies: 'Case studies', architecture: 'Model guide' };
function closeNavigation() {
  $('sidebar').classList.remove('open');
  $('nav-backdrop').hidden = true;
  $('mobile-menu').setAttribute('aria-expanded', 'false');
}

function route() {
  const name = location.hash.slice(1);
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
  if (state.page === 'studies') renderStudies();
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
  if (button.dataset.study) loadStudy(studies.find(study => study.id === button.dataset.study));
  if (button.dataset.openStudyRun !== undefined) openStudyRun(Number(button.dataset.openStudyRun));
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
  const success = await loadProgram({ id: 'custom', title: 'Custom program', file: 'custom.asm', source }, state.config, 0, true);
  submit.disabled = false;
  if (success) {
    $('editor-dialog').close();
    location.hash = 'simulation';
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
  await loadProgram(state.samples[0], defaults, 8);
  if (state.page === 'studies') renderStudies();
  if (state.page === 'compare') renderCompare();
} catch (error) {
  state.loading = false;
  state.error = error.message;
  $('engine-status').className = 'engine-status offline';
  render();
  showToast(error.message);
}
