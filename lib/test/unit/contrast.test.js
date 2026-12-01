'use strict';
// WCAG contrast gate for the shipped themes (:root dark, .light, .sepia). Every text token is checked
// against every surface it can land on, including the hover and elevated rows where a barely-passing
// pair can dip below AA. This once missed sepia --warn-text at 4.09:1 on --pill-hover, which axe does
// not catch because it does not evaluate hover states. Pure parsing + math: no browser, no deps.
// Run: `npm run test:unit`.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const PROJECT = path.resolve(__dirname, '..', '..', '..');
const CSS = path.join(PROJECT, 'lib', 'public', 'css', 'app.css');

let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };

// Relative luminance per WCAG 2.x.
const luminance = (hex) => {
  const c = String(hex).replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const parseThemes = (css) => {
  const themes = {};
  const re = /^(?::root|\.light|\.sepia)\s*\{([\s\S]*?)^\}/gm;
  let m;
  while ((m = re.exec(css))) {
    const selector = m[0].slice(0, m[0].indexOf('{')).trim();
    const vars = {};
    for (const v of m[1].matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) vars[v[1]] = v[2];
    themes[selector] = vars;
  }
  return themes;
};

try {
  const themes = parseThemes(fs.readFileSync(CSS, 'utf-8'));
  ok(Object.keys(themes).length === 3, 'the three theme token blocks parse (:root, .light, .sepia)');

  // Text tokens and the neutral surfaces they can appear on. --user-bg and --cite-bg are paired
  // separately below, since their matching text tokens are the only ones that land on them.
  const TEXT = ['--text', '--text-mid', '--text-dim', '--accent', '--warn-text', '--error', '--success'];
  const SURFACE = ['--bg', '--surface', '--surface2', '--pill-bg', '--pill-hover', '--bg-elev', '--accent-dim', '--warn-bg', '--success-bg'];

  for (const [theme, vars] of Object.entries(themes)) {
    ok(!!vars['--warn-text'] && !!vars['--pill-hover'] && !!vars['--bg-elev'],
      `${theme} defines the tokens the contrast check depends on`);
    for (const fg of TEXT) {
      for (const bg of SURFACE) {
        if (!vars[fg] || !vars[bg]) continue;
        const ratio = contrast(vars[fg], vars[bg]);
        ok(ratio >= 4.5, `${theme} ${fg} on ${bg} meets AA (${ratio.toFixed(2)}:1)`);
      }
    }
    for (const [fg, bg] of [['--cite-text', '--cite-bg'], ['--user-text', '--user-bg']]) {
      if (!vars[fg] || !vars[bg]) continue;
      const ratio = contrast(vars[fg], vars[bg]);
      ok(ratio >= 4.5, `${theme} ${fg} on ${bg} meets AA (${ratio.toFixed(2)}:1)`);
    }
  }

  console.log(`\nALL CONTRAST UNIT TESTS PASSED (${checks} checks)`);
} catch (e) {
  console.error('\n✗ CONTRAST UNIT TEST FAILED:', e.message);
  process.exitCode = 1;
}
