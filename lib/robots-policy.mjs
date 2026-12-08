const unreserved = /^[a-z0-9._~-]$/iu;

function normalizePath(path) {
  return path.replace(/%([a-f0-9]{2})|[^\x00-\x7f]/giu, (match, encoded) => {
    if (!encoded) return encodeURIComponent(match);
    const char = String.fromCharCode(Number.parseInt(encoded, 16));
    return unreserved.test(char) ? char : match.toUpperCase();
  });
}

// Match REP wildcards without building a backtracking regular expression.
function compile(value, allow) {
  const normalized = normalizePath(value);
  const end = normalized.endsWith('$');
  const pattern = (end ? normalized.slice(0, -1) : normalized).replace(/\*+/gu, '*');
  const weight = pattern.replace(/%[A-F0-9]{2}/gu, 'x').length;
  const [prefix, ...fragments] = pattern.split('*');
  const suffix = end && fragments.length ? fragments.pop() : '';
  return {
    allow, weight,
    matches(path) {
      if (!path.startsWith(prefix)) return false;
      if (!pattern.includes('*')) return !end || path.length === prefix.length;
      if (suffix && !path.endsWith(suffix)) return false;
      let offset = prefix.length;
      const boundary = path.length - suffix.length;
      for (const fragment of fragments) {
        if (!fragment) continue;
        const found = path.indexOf(fragment, offset);
        if (found < 0) return false;
        offset = found + fragment.length;
        if (offset > boundary) return false;
      }
      return offset <= boundary;
    },
  };
}

export function robotsPolicy(source, product) {
  const groups = [];
  let group;
  for (const raw of source.split(/\r?\n/u)) {
    const line = raw.split('#', 1)[0].trim();
    const field = /^([a-z-]+)\s*:\s*(.*)$/iu.exec(line);
    if (!field) continue;
    const name = field[1].toLowerCase(), value = field[2].trim();
    if (name === 'user-agent' && /^(?:[a-z_-]+|\*)$/iu.test(value)) {
      if (!group || group.started) {
        group = { agents: new Set(), rules: [] };
        groups.push(group);
      }
      group.agents.add(value.toLowerCase());
    } else if (group && (name === 'allow' || name === 'disallow')) {
      group.started = true;
      if (value.startsWith('/')) group.rules.push(compile(value, name === 'allow'));
    }
  }
  const named = groups.filter(group => group.agents.has(product.toLowerCase()));
  const rules = (named.length ? named : groups.filter(group => group.agents.has('*')))
    .flatMap(group => group.rules);
  if (rules.length > 4096) throw new Error('robots.txt exceeds the applicable rule limit');
  rules.sort((a, b) => b.weight - a.weight || Number(b.allow) - Number(a.allow));
  return url => {
    const query = url.search || (url.href.split('#', 1)[0].endsWith('?') ? '?' : '');
    const path = normalizePath(url.pathname + query);
    return rules.find(rule => rule.matches(path))?.allow ?? true;
  };
}
