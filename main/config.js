// Loads the bundled defaults, then overlays the user's editable copy in %APPDATA%.
const fs = require('fs');
const path = require('path');

const DEFAULTS_PATH = path.join(__dirname, '..', 'config.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Objects merge key by key (so a user can override one state), arrays and scalars replace.
function merge(base, over) {
  if (Array.isArray(base) || Array.isArray(over)) return over === undefined ? base : over;
  if (base && typeof base === 'object' && over && typeof over === 'object') {
    const out = { ...base };
    for (const k of Object.keys(over)) out[k] = merge(base[k], over[k]);
    return out;
  }
  return over === undefined ? base : over;
}

function loadConfig(userDir) {
  const defaults = readJson(DEFAULTS_PATH);
  const userPath = path.join(userDir, 'config.json');
  try {
    if (!fs.existsSync(userPath)) {
      fs.mkdirSync(userDir, { recursive: true });
      fs.copyFileSync(DEFAULTS_PATH, userPath);
    }
    return { config: merge(defaults, readJson(userPath)), path: userPath, error: null };
  } catch (e) {
    return { config: defaults, path: userPath, error: `config.json could not be read, using defaults: ${e.message}` };
  }
}

module.exports = { loadConfig };
