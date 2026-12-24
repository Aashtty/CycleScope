const operandWait = /^Waiting for (P\d+) from I(\d+)$/;
const branches = new Set(['BEQ', 'BNE']);

export function analyzeTrace(trace) {
  const config = trace.config;
  const instructions = new Map();
  const waits = new Map();
  const misses = [];
  const redirects = [];
  const branchOutcomes = [];
  for (const snapshot of trace.snapshots) {
    for (const instruction of snapshot.instructions) {
      instructions.set(instruction.id, instruction);
      if (instruction.stage === 'Retire' && branches.has(instruction.op)) branchOutcomes.push(instruction.branch.taken);
      if (!instruction.wait) continue;
      const key = instruction.id + '/' + instruction.wait;
      const wait = waits.get(key);
      if (wait) wait.cycles++;
      else waits.set(key, { instruction, cycle: snapshot.cycle, cycles: 1 });
    }
    for (const event of snapshot.events) {
      const record = { cycle: snapshot.cycle, instruction: instructions.get(event.id), detail: event.detail };
      if (event.type === 'cache-miss') misses.push(record);
      if (event.type === 'branch-miss') redirects.push(record);
    }
  }
  const survived = record => record.instruction && instructions.get(record.instruction.id).stage !== 'Squashed';
  const observed = [...waits.values()].filter(survived).sort((a, b) => b.cycles - a.cycles);
  const dependency = observed.find(item => operandWait.test(item.instruction.wait));
  const producer = dependency && instructions.get(Number(operandWait.exec(dependency.instruction.wait)[2]));
  const waitingForLoad = observed.find(item => {
    const match = operandWait.exec(item.instruction.wait);
    return match && misses.some(miss => miss.instruction.id === Number(match[2]) && survived(miss));
  });
  const loadProducer = waitingForLoad && Number(operandWait.exec(waitingForLoad.instruction.wait)[2]);
  const miss = misses.find(item => item.instruction.id === loadProducer) ?? misses.find(survived) ?? misses[0];
  const branch = redirects.find(survived) ?? redirects[0];
  const rob = observed.find(item => item.instruction.wait === 'Reorder buffer is full');
  const issue = observed.find(item => item.instruction.wait === 'Issue width exhausted this cycle');
  const other = observed.find(item => !operandWait.test(item.instruction.wait));
  const end = trace.snapshots.at(-1);
  const findings = [];

  if (trace.outcome === 'fault') {
    const fault = end.instructions.find(instruction => instruction.stage === 'Fault');
    if (fault) findings.push({ kind: 'Program fault', icon: 'info', title: 'Execution stopped at a fault',
      detail: end.architecture.fault, cycle: end.cycle, instruction: fault });
  }
  if (miss) {
    const dependent = waitingForLoad?.instruction;
    const newer = dependent && instructions.get(dependent.id);
    const address = miss.instruction.address;
    const overlap = trace.snapshots.slice(miss.cycle + 1, miss.instruction.finish)
      .flatMap(snapshot => snapshot.instructions)
      .find(d => d.id > miss.instruction.id && d.stage === 'Issue' && !['HALT', 'END'].includes(d.op) &&
        instructions.get(d.id).stage !== 'Squashed');
    const waitDetail = dependent
      ? ' ' + lineOf(dependent) + ' waited for that value' +
        (newer.issued >= 0 ? ' and issued at cycle ' + newer.issued + '.' : '.')
      : '';
    findings.push({ kind: 'Cache miss', icon: 'database', title: 'A load waited on memory',
      detail: lineOf(miss.instruction) + ' missed in the cache when it requested word ' + address + '. The engine scheduled ' +
        (miss.instruction.finish - miss.cycle) + ' execution cycles for the load.' + waitDetail +
        (overlap ? ' ' + lineOf(overlap) + ' still issued during the miss at cycle ' + overlap.issued + '.' : ''),
      cycle: miss.cycle, instruction: miss.instruction, relatedLines: [dependent?.line, overlap?.line] });
  }
  if (dependency && dependency !== waitingForLoad) {
    const { instruction, cycle, cycles } = dependency;
    const value = operandWait.exec(instruction.wait)[1];
    findings.push({ kind: 'Data dependency', icon: 'link', title: 'An instruction waited for an earlier result',
      detail: lineOf(instruction) + ' was waiting for ' + value + (producer ? ' from ' + lineOf(producer).toLowerCase() : '') +
        ' in ' + cycles + (cycles === 1 ? ' snapshot.' : ' snapshots.'),
      cycle, instruction, relatedLines: [producer?.line] });
  }
  if (branch) {
    const resolved = branch.instruction.branch;
    const guess = resolved.predicted ? 'jump to its target' : 'continue to the next instruction';
    const result = resolved.taken ? 'took the target' : 'continued to the next line';
    const recovery = trace.snapshots[branch.cycle].events.find(event => event.type === 'squash' && event.id === branch.instruction.id);
    const discarded = recovery ? Number.parseInt(recovery.detail, 10) : 0;
    findings.push({ kind: 'Branch recovery', icon: 'branch', title: 'A branch sent fetch down the wrong path',
      detail: lineOf(branch.instruction) + ' was predicted to ' + guess + '. It ' + result + '. Fetch redirected' +
        (discarded ? ' and discarded ' + discarded + ' younger ' + (discarded === 1 ? 'instruction.' : 'instructions.') : '.'),
      cycle: branch.cycle, instruction: branch.instruction });
  }
  if (other) {
    const wait = other.instruction.wait;
    const headBlocked = wait === 'ROB head is blocking completed younger instructions';
    const title = headBlocked ? 'Later instructions finished first' :
      other === rob ? 'The reorder buffer filled up' : 'The pipeline reported a wait';
    const detail = headBlocked
      ? 'Later instructions had results ready, but they could not commit before ' + lineOf(other.instruction).toLowerCase() + '.'
      : lineOf(other.instruction) + ' reported “' + wait + '”.';
    findings.push({ kind: 'Pipeline wait', icon: 'hourglass',
      title, detail: detail + ' The trace shows this wait in ' + other.cycles + (other.cycles === 1 ? ' cycle.' : ' cycles.'),
      cycle: other.cycle, instruction: other.instruction });
  }

  // Choose one knob backed by the baseline. Its measured effect comes from a second engine run.
  let experiment = null;
  if (trace.outcome !== 'fault') {
    if (miss && config.missLatency > config.hitLatency) {
      experiment = { field: 'missLatency', before: config.missLatency, after: config.hitLatency,
        label: 'Cache miss latency', unit: ' cycles', action: 'Try a shorter cache miss',
        reason: 'Test whether a shorter miss changes when your program finishes.', cycle: miss.cycle,
        consumer: waitingForLoad && instructions.get(waitingForLoad.instruction.id) };
    } else if (branch) {
      const takenCount = branchOutcomes.filter(Boolean).length;
      const favored = branchOutcomes.length ? (takenCount * 2 >= branchOutcomes.length ? 'taken' : 'not-taken')
        : (branch.instruction.branch.taken ? 'taken' : 'not-taken');
      const alternate = favored === config.predictor
        ? (favored === 'taken' ? 'not-taken' : 'taken') : favored;
      experiment = { field: 'predictor', before: config.predictor, after: alternate,
        label: 'Branch predictor', unit: '', action: 'Try a different predictor',
        reason: 'Test whether a different guess changes how much work the core discards.', cycle: branch.cycle };
    } else if (rob && config.robSize < 40) {
      experiment = { field: 'robSize', before: config.robSize, after: Math.min(40, config.robSize * 2),
        label: 'Reorder buffer capacity', unit: ' entries', action: 'Try a larger reorder buffer',
        reason: 'Test whether keeping more instructions in flight reduces the wait.', cycle: rob.cycle };
    } else if (issue && config.issueWidth < 4) {
      experiment = { field: 'issueWidth', before: config.issueWidth, after: config.issueWidth + 1,
        label: 'Issue width', unit: ' per cycle', action: 'Try a wider issue stage',
        reason: 'Test whether an extra issue slot lets ready instructions start sooner.', cycle: issue.cycle };
    } else if (producer?.op === 'MUL' && config.mulLatency > 1) {
      experiment = { field: 'mulLatency', before: config.mulLatency, after: Math.max(1, Math.floor(config.mulLatency / 2)),
        label: 'Multiply latency', unit: ' cycles', action: 'Try a faster multiply',
        reason: 'Test whether getting the multiply result sooner changes the downstream wait.', cycle: dependency.cycle };
    }
  }
  return { findings, experiment };
}

function lineOf(instruction) {
  return instruction.line > 0 ? 'Line ' + instruction.line : instruction.op;
}
