import { icon } from './icons.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const cpuNames = { haswell: 'Intel Haswell', skylake: 'Intel Skylake', znver2: 'AMD Zen 2' };
const example = `void add_offset(unsigned n, unsigned *restrict out,
                const unsigned *restrict in, unsigned offset) {
    for (unsigned i = 0; i < n; ++i) {
        out[i] = in[i] + offset;
    }
}
`;

async function api(payload) {
  const response = await fetch('/api/compiler', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'Compiler Lab returned HTTP ' + response.status + '.');
  return data;
}

const option = (value, label, selected) => '<option value="' + escape(value) + '"' +
  (value === selected ? ' selected' : '') + '>' + escape(label) + '</option>';
const levelOptions = selected => ['O0', 'O1', 'O2', 'O3'].map(level => option(level, '-' + level, selected)).join('');

function irCounts(ir) {
  const instructions = ir.split('\n').filter(line => /^  (?:%[^\s]+ = )?[a-z]+\s/.test(line));
  return [
    ['Allocas', instructions.filter(line => / = alloca\b/.test(line)).length],
    ['Loads + stores', instructions.filter(line => /^  (?:%[^\s]+ = )?(?:load|store)\b/.test(line)).length],
    ['Vector IR ops', instructions.filter(line => /<\d+ x /.test(line)).length],
  ];
}

function facts(items) {
  return '<dl class="lab-facts">' + items.map(([label, value]) =>
    '<div><dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd></div>').join('') + '</dl>';
}

function sourceExcerpt(block) {
  return escape(block?.ops.map(op => op.text).join('\n') ?? '');
}

function renderMca(output, result, block) {
  const m = result.metrics;
  const max = result.ports[0]?.value || 1;
  output.innerHTML = facts([
    ['Block throughput · cycles', m.blockThroughput], ['Instructions per cycle', m.ipc],
    ['Cycles across ' + m.iterations + ' repetitions', m.cycles],
  ]) + '<div class="lab-mca-detail"><label class="lab-work-items">Work items per block <input type="number" min="1" max="4096" ' +
    'placeholder="Optional" aria-describedby="lab-work-help-' + block.id + '-' + output.dataset.variant + '"></label>' +
    '<p id="lab-work-help-' + block.id + '-' + output.dataset.variant + '">Enter the number of elements this block processes to estimate cycles per element.</p>' +
    '<p class="lab-normalized" aria-live="polite"></p>' +
    (result.ports.length ? '<h4>Resource use per repetition</h4><ul class="lab-ports">' +
      result.ports.slice(0, 8).map(port => '<li><span>' + escape(port.name) + '</span><i aria-hidden="true" style="--port-width:' +
        (port.value / max * 100) + '%"></i><strong>' + escape(port.value) + '</strong></li>').join('') + '</ul>' : '') +
    '<h4>Selected instructions' + (block.line ? ' · line ' + block.line : '') + '</h4>' +
    '<pre tabindex="0" class="lab-code lab-block-code"><code>' + sourceExcerpt(block) + '</code></pre>' +
    (result.timeline.trim() ? '<h4>LLVM MCA timeline</h4><p class="muted">D dispatch · = wait · e execute · E execution done · R retire</p>' +
      '<pre tabindex="0" class="lab-code lab-timeline"><code>' + escape(result.timeline) + '</code></pre>' : '') +
    (result.warnings ? '<p class="lab-tool-warning">' + escape(result.warnings) + '</p>' : '') +
    '<details><summary>View full llvm-mca report</summary><pre tabindex="0" class="lab-code"><code>' +
    escape(result.raw) + '</code></pre></details></div>';
  const work = output.querySelector('.lab-work-items input');
  work.addEventListener('input', () => {
    const items = work.valueAsNumber;
    output.querySelector('.lab-normalized').textContent = work.validity.valid && items >= 1
      ? (m.blockThroughput / items).toFixed(3) + ' throughput cycles per element' : '';
  });
}

function renderOutput(container, result, payload, editor) {
  const tabs = [['ir', 'LLVM IR'], ['assembly', 'Assembly'], ['remarks', 'Optimization remarks']];
  const warnings = result.variants.flatMap(v => v.diagnostics ?? []);
  const version = result.toolchain;
  container.innerHTML = '<section class="panel lab-output"><div class="panel-header"><div><h2>Compiler comparison</h2><p>' +
    escape(cpuNames[result.cpu]) + ' · ' + escape(version.target) + ' · ' + escape(version.clang) +
    '</p></div></div>' + (warnings.length ? '<details class="lab-warnings"><summary>Compiler warnings</summary><pre>' +
      escape([...new Set(warnings)].join('\n')) + '</pre></details>' : '') +
    '<div class="lab-tabs" role="group" aria-label="Compiler output">' + tabs.map(([id, label]) =>
      '<button type="button" data-lab-tab="' + id + '">' + label + '</button>').join('') + '</div>' +
    '<div class="lab-output-grid"></div></section>' +
    '<section class="panel lab-machine"><div class="panel-header"><div><h2>What does a block cost?</h2>' +
    '<p>LLVM MCA uses the selected CPU’s scheduling model. Choose a block from each build to inspect its throughput, resource use, and instruction timeline.</p></div></div>' +
    '<p class="lab-machine-note">Each estimate repeats one straight-line block. Instructions that change control flow are excluded. An optimized block may process more elements per repetition.</p>' +
    (version.mca ? '<div class="lab-mca-grid">' + result.variants.map(variant => {
      const blocks = variant.blocks;
      const defaultBlock = blocks.filter(block => block.loop).sort((a, b) => b.ops.length - a.ops.length)[0] ?? blocks[0];
      return '<section class="lab-mca-card"><h3>-' + escape(variant.level) + '</h3>' +
        (defaultBlock ? '<label>Generated block <select>' + blocks.map(block => option(block.id, block.function + ' · block ' +
          (block.id + 1) + (block.loop ? ' · loop' : '') + (block.line ? ' · line ' + block.line : '') +
          ' · ' + block.ops.length + ' instructions', defaultBlock.id)).join('') + '</select></label>' +
          '<button class="button button-small" type="button">' + icon('activity', 14) + 'Analyze this block</button>' +
          '<div class="lab-mca-result" data-variant="' + variant.level + '" aria-live="polite"></div>' : '<p class="muted">No eligible straight-line block was emitted.</p>') + '</section>';
    }).join('') + '</div>' : '<p class="lab-machine-note" role="status">The worker has Clang. Connect llvm-mca to enable block analysis.</p>') + '</section>';

  function showTab(view) {
    for (const button of container.querySelectorAll('[data-lab-tab]')) {
      button.setAttribute('aria-pressed', String(button.dataset.labTab === view));
    }
    container.querySelector('.lab-output-grid').innerHTML = result.variants.map(variant => {
      const content = view === 'remarks' ? variant.remarks.length ?
        '<ul class="lab-remarks">' + variant.remarks.map(remark =>
          '<li><div><strong>' + escape(remark.kind) + '</strong><span>' + escape(remark.pass) +
          '</span><button class="button button-small" type="button" data-source-line="' + remark.line +
          '">Line ' + remark.line + '</button></div><p>' + escape(remark.message) + '</p></li>').join('') + '</ul>' :
        '<p class="lab-machine-note">Clang emitted no source-linked remarks for this build.</p>' :
        '<pre tabindex="0" aria-label="-' + variant.level + ' ' + view + '" class="lab-code"><code>' +
        escape(variant[view]) + '</code></pre>';
      return '<section class="lab-variant"><h3>-' + escape(variant.level) + '</h3>' + facts(irCounts(variant.ir)) + content + '</section>';
    }).join('');
  }
  showTab('ir');
  for (const tab of container.querySelectorAll('[data-lab-tab]')) tab.addEventListener('click', () => showTab(tab.dataset.labTab));
  container.querySelector('.lab-output-grid').addEventListener('click', event => {
    const line = Number(event.target.closest('[data-source-line]')?.dataset.sourceLine);
    const lines = editor.value.split('\n');
    if (!line || line > lines.length) return;
    const start = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0);
    editor.focus();
    editor.setSelectionRange(start, start + lines[line - 1].length);
    editor.scrollTop = Math.max(0, line - 3) * 20;
  });
  for (const [index, card] of [...container.querySelectorAll('.lab-mca-card')].entries()) {
    const select = card.querySelector('select');
    if (!select) continue;
    const button = card.querySelector('button');
    const output = card.querySelector('.lab-mca-result');
    const variant = result.variants[index];
    select.addEventListener('change', () => { output.textContent = ''; });
    button.addEventListener('click', async () => {
      select.disabled = button.disabled = true;
      output.classList.remove('lab-tool-error');
      output.textContent = 'Running LLVM MCA…';
      const block = variant.blocks.find(item => item.id === Number(select.value));
      try {
        const data = await api({ action: 'analyze', source: payload.source, cpu: payload.cpu, level: variant.level, block: block.id });
        renderMca(output, data, block);
      } catch (error) {
        output.textContent = error.message;
        output.classList.add('lab-tool-error');
      } finally {
        select.disabled = button.disabled = false;
      }
    });
  }
}

export function mountCompilerLab(view) {
  if (view.childElementCount) return;
  view.innerHTML = '<div class="page-heading"><div><h1 id="compiler-title">Compiler Lab</h1>' +
    '<p>See what LLVM changes in your C code and what the generated instructions ask of the CPU.</p></div>' +
    '<a class="button" href="/compiler.md" target="_blank" rel="noopener">' + icon('book') + 'Lab guide</a></div>' +
    '<form class="lab-workspace"><section class="panel lab-input"><div class="panel-header"><div>' +
    '<h2><label for="lab-source">Your C kernel</label></h2><p>Use a small, self-contained C function.</p></div>' +
    '<button class="button button-small" id="lab-example" type="button">Load a loop example</button></div>' +
    '<textarea id="lab-source" spellcheck="false" placeholder="Paste a C function here" required></textarea></section>' +
    '<section class="panel lab-config"><div class="panel-header"><div><h2>Compilation settings</h2><p>Both builds use the same source and CPU.</p></div></div>' +
    '<div class="lab-config-body"><label>Target CPU<select name="cpu">' + Object.entries(cpuNames).map(([id, name]) => option(id, name, 'haswell')).join('') +
    '</select></label><div class="lab-levels"><label>Run A<select name="levelA">' + levelOptions('O0') +
    '</select></label><label>Run B<select name="levelB">' + levelOptions('O2') + '</select></label></div>' +
    '<ol class="lab-flow"><li>Clang emits LLVM IR</li><li>LLVM lowers that IR to x86-64</li><li>Inspect a block with LLVM MCA</li></ol>' +
    '<button class="button button-primary" type="submit">' + icon('play', 14) + 'Compile and compare</button></div></section></form>' +
    '<pre class="lab-status" role="status" hidden></pre><div class="lab-results"></div>';
  const form = view.querySelector('form');
  const editor = view.querySelector('textarea');
  const output = view.querySelector('.lab-results');
  const status = view.querySelector('.lab-status');
  let revision = 0;

  function reset() {
    ++revision;
    output.replaceChildren();
    status.hidden = true;
  }

  form.addEventListener('input', reset);
  view.querySelector('#lab-example').addEventListener('click', () => { editor.value = example; reset(); editor.focus(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    reset();
    const request = revision;
    const payload = { action: 'compile', source: editor.value, ...Object.fromEntries(new FormData(form)) };
    status.textContent = 'Compiling both versions of your kernel…';
    status.hidden = false;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const data = await api(payload);
      if (request !== revision) return;
      renderOutput(output, data, payload, editor);
      status.hidden = true;
      const heading = output.querySelector('h2');
      heading.tabIndex = -1;
      heading.focus();
    } catch (error) {
      if (request === revision) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
