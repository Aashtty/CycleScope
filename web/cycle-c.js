import { icon } from './icons.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function mountCycleCompiler(view, { run, compare }) {
  if (view.childElementCount) return;
  view.innerHTML = '<div class="page-heading"><div><h1 id="compiler-title">C to CycleScope</h1>' +
    '<p>Write C, see how LLVM lowers it, then step through the generated program on your simulated CPU.</p></div>' +
    '<a class="button" href="/compiler.md" target="_blank" rel="noopener">' + icon('book') + 'C subset guide</a></div>' +
    '<section class="panel lab-input"><div class="panel-header"><div><h2><label for="cycle-c-source">Your C program</label></h2>' +
    '<p>Define <code>int kernel(void)</code>. The return value appears in <code>R7</code>.</p></div>' +
    '<label class="cycle-sample">Precompiled sample <select aria-label="Precompiled sample"><option value="">Choose a sample</option></select></label></div>' +
    '<textarea id="cycle-c-source" class="cycle-c-editor" spellcheck="false" placeholder="int kernel(void) { return 42; }"></textarea>' +
    '<div class="cycle-compiler-actions"><button type="button" class="button button-primary" id="cycle-compile">' + icon('code', 14) +
    'Compile C</button><span class="muted">LLVM IR → CycleScope assembly</span></div></section>' +
    '<pre class="lab-status" role="status" hidden></pre><div class="lab-results"></div><div class="comparison-output"></div>';
  const el = selector => view.querySelector(selector);
  const editor = el('textarea');
  const picker = el('select');
  const status = el('.lab-status');
  const output = el('.lab-results');
  const comparison = el('.comparison-output');
  let samples = [];
  let revision = 0;

  function reset() {
    ++revision;
    status.hidden = true;
    output.replaceChildren();
    comparison.replaceChildren();
  }

  fetch('/cycle-samples.json').then(response => response.ok ? response.json() : []).then(data => {
    samples = data;
    picker.insertAdjacentHTML('beforeend', samples.map(sample =>
      '<option value="' + escape(sample.id) + '">' + escape(sample.title) + '</option>').join(''));
  }).catch(() => { picker.disabled = true; });
  picker.addEventListener('change', () => {
    const sample = samples.find(s => s.id === picker.value);
    if (!sample) return;
    reset();
    editor.value = sample.source;
    show(sample, sample.title);
  });
  editor.addEventListener('input', () => { picker.value = ''; reset(); });

  function show(data, name) {
    output.innerHTML = '<section class="panel"><div class="panel-header"><div><h2>LLVM output</h2>' +
      '<p>Compare a small-multiply pass that replaces eligible multiplies with short addition chains.</p></div>' +
      '<label class="cycle-pass"><input type="checkbox"> Small-multiply pass</label></div>' +
      '<div class="lab-output-grid"><section class="lab-variant"><h3>LLVM IR</h3>' +
      '<pre class="lab-code" tabindex="0"><code></code></pre></section><section class="lab-variant"><h3>CycleScope assembly</h3>' +
      '<pre class="lab-code" tabindex="0"><code></code></pre></section></div>' +
      '<div class="cycle-compiler-actions"><button type="button" class="button button-primary" id="cycle-execute">' +
      icon('play', 14) + 'Open in simulator</button><button type="button" class="button" id="cycle-compare">' +
      icon('compare', 14) + 'Compare pass off and on</button></div></section>';
    const toggle = output.querySelector('input');
    const [irCode, asmCode] = output.querySelectorAll('pre code');
    const selected = () => data.variants[Number(toggle.checked)];
    const refresh = () => {
      const variant = selected();
      irCode.textContent = variant.ir;
      asmCode.innerHTML = variant.asm.trimEnd().split('\n').map(row => {
        const match = /\s+; C line (\d+)$/.exec(row);
        return match ? escape(row.slice(0, match.index)) + ' <button class="cycle-line" type="button" data-c-line="' +
          Number(match[1]) + '">C line ' + Number(match[1]) + '</button>' : escape(row);
      }).join('\n');
    };
    refresh();
    toggle.addEventListener('change', refresh);
    asmCode.addEventListener('click', event => {
      const number = Number(event.target.closest('[data-c-line]')?.dataset.cLine);
      const lines = editor.value.split('\n');
      if (!number || number > lines.length) return;
      const start = lines.slice(0, number - 1).join('\n').length + (number > 1 ? 1 : 0);
      editor.focus();
      editor.setSelectionRange(start, start + lines[number - 1].length);
      editor.scrollTop = Math.max(0, number - 3) * 20;
    });
    el('#cycle-execute').addEventListener('click', () => run(selected().asm, name, editor.value));
    const compareButton = el('#cycle-compare');
    compareButton.addEventListener('click', async () => {
      const request = revision;
      compareButton.disabled = true;
      comparison.textContent = 'Simulating both variants…';
      try {
        await compare(data.variants.map(variant => variant.asm), comparison, () => revision === request);
      } catch (error) {
        if (revision === request) comparison.textContent = error.message;
      } finally { compareButton.disabled = false; }
    });
  }

  el('#cycle-compile').addEventListener('click', async event => {
    reset();
    if (!editor.value.trim()) {
      status.hidden = false;
      status.textContent = 'Enter a C program or choose a precompiled sample.';
      return;
    }
    const current = revision;
    const button = event.currentTarget;
    button.disabled = true;
    status.hidden = false;
    status.textContent = 'Compiling your C program…';
    try {
      const response = await fetch('/api/cycle-compile', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: editor.value }) });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error ?? 'Compiler unavailable. You can still use a precompiled sample.');
      if (current !== revision) return;
      status.hidden = true;
      show(data, 'C program');
    } catch (error) {
      if (current === revision) status.textContent = error.message;
    } finally { button.disabled = false; }
  });
}
