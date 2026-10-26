// Turns a tool call into a state name plus a one-line detail, using config.stateRules.
const toList = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);

// A rule whose regex does not compile never matches, and is reported: bad gets { index, state, regex,
// error } for each, and the log says which rule it was, so a typo in config.json is not silent.
function compileRules(rules, bad = []) {
  return (rules || []).map((r, index) => {
    let re = null;
    let broken = false;
    if (r.match && r.match.regex) {
      try { re = new RegExp(r.match.regex, r.match.flags || 'i'); } catch (e) {
        broken = true;
        bad.push({ index, state: r.state, regex: r.match.regex, error: e.message });
        console.warn(`config.json stateRules[${index}] (${r.state}): bad regex, the rule never matches: ${e.message}`);
      }
    }
    return { ...r, match: r.match || {}, re, broken };
  });
}

function shortPath(p) {
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  return parts.slice(-2).join('/');
}

function clip(s, n = 90) {
  const one = String(s).replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

function detailOf(tool, input, config) {
  input = input || {};
  if (tool.startsWith('mcp__')) {
    const [, server, name] = tool.split('__');
    return clip(`${(server || '').replace(/^claude_ai_/, '')} · ${name || ''}`);
  }
  if (tool === 'Grep' && input.pattern) return clip(`"${input.pattern}"${input.path ? ' in ' + shortPath(input.path) : ''}`);
  if ((tool === 'Agent' || tool === 'Task') && (input.subagent_type || input.description)) {
    return clip(`${input.subagent_type || 'agent'}: ${input.description || ''}`);
  }
  for (const f of config.detailFields || []) {
    const v = input[f];
    if (typeof v === 'string' && v.trim()) return clip(/path$/.test(f) ? shortPath(v) : v);
  }
  return '';
}

function makeClassifier(config) {
  const badRules = [];
  const rules = compileRules(config.stateRules, badRules);
  function classify(tool, input) {
    const detail = detailOf(tool, input, config);
    for (const r of rules) {
      if (r.broken) continue;
      const m = r.match;
      if (m.tool && !toList(m.tool).includes(tool)) continue;
      if (m.toolPrefix && !tool.startsWith(m.toolPrefix)) continue;
      if (r.re) {
        const v = (input || {})[m.inputField || 'command'];
        if (typeof v !== 'string' || !r.re.test(v)) continue;
      }
      return { state: r.state, detail };
    }
    return { state: config.fallbackState || 'running', detail };
  }
  classify.badRules = badRules;
  return classify;
}

module.exports = { makeClassifier, compileRules, clip, shortPath };
