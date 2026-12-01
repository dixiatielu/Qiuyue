/** Appearance preferences are browser-local and never part of the daemon configuration. */
export const DEFAULT_APPEARANCE = { accent: '#315F4B', mode: 'system' };
export const APPEARANCE_KEY = 'qiuyue.webui.appearance.v1';

export function normalizeColor(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^#/, '');
  if (/^[\da-f]{6}$/i.test(raw)) return `#${raw.toUpperCase()}`;
  if (/^[\da-f]{3}$/i.test(raw)) return `#${[...raw].map(c => c + c).join('').toUpperCase()}`;
  return null;
}

export function normalizeAppearance(value) {
  return {
    accent: normalizeColor(value?.accent) ?? DEFAULT_APPEARANCE.accent,
    mode: ['light', 'dark', 'system'].includes(value?.mode) ? value.mode : DEFAULT_APPEARANCE.mode,
  };
}

const rgb = color => [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
const hex = channels => `#${channels.map(c => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
const mix = (a, b, ratio) => hex(rgb(a).map((c, i) => c * (1 - ratio) + rgb(b)[i] * ratio));
const luminance = color => rgb(color).map(c => { c /= 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; })
  .reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);

export function contrastRatio(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

function readable(color, surfaces, dark) {
  const target = dark ? '#FFFFFF' : '#000000';
  for (let step = 0; step <= 100; step++) {
    const candidate = mix(color, target, step / 100);
    if (surfaces.every(surface => contrastRatio(candidate, surface) >= 4.7)) return candidate;
  }
  return target;
}

export function themeTokens(color, dark = false) {
  const accent = normalizeColor(color) ?? DEFAULT_APPEARANCE.accent;
  const panel = dark ? mix('#161A20', accent, .055) : '#FFFFFF';
  const bg = dark ? mix('#0E1116', accent, .045) : mix('#F6F4EE', accent, .028);
  const panel2 = dark ? mix('#1E232B', accent, .075) : mix('#F2F0EA', accent, .035);
  const soft = mix(panel, accent, dark ? .19 : .085);
  const side = dark ? mix('#0B0E12', accent, .16) : mix('#172221', accent, .26);
  const navActive = dark ? mix('#1D242D', accent, .24) : mix('#FAF9F4', accent, .13);
  const onAccent = contrastRatio(accent, '#FFFFFF') >= contrastRatio(accent, '#000000') ? '#FFFFFF' : '#000000';
  const readableAccent = readable(accent, [bg, panel, soft], dark);
  return {
    bg,
    panel,
    'panel-2': panel2,
    'panel-3': dark ? mix('#252B35', accent, .08) : mix('#EBE8DF', accent, .04),
    text: dark ? '#ECEFF3' : '#1E242B',
    muted: dark ? '#9AA3B1' : '#5D6671',
    line: dark ? mix(panel, '#FFFFFF', .11) : mix('#E2DFD6', accent, .06),
    'line-strong': dark ? mix(panel, '#FFFFFF', .19) : mix('#CFCBC0', accent, .09),
    accent: readableAccent,
    'accent-fill': accent,
    'on-accent': onAccent,
    'accent-hover': mix(accent, onAccent === '#FFFFFF' ? '#000000' : '#FFFFFF', .11),
    'accent-soft': soft,
    'accent-line': mix(panel, accent, dark ? .42 : .24),
    'accent-art': mix(panel, accent, dark ? .52 : .56),
    'side-bg': side,
    'side-hover': mix(side, '#FFFFFF', .065),
    'side-text': mix(side, '#F5F3EC', .84),
    'side-muted': mix(side, '#E5E2D8', .62),
    'side-line': mix(side, '#FFFFFF', .13),
    'nav-active': navActive,
    'nav-text': readable(accent, [navActive], dark),
  };
}

export function readAppearance(storage) {
  try { return normalizeAppearance(JSON.parse(storage.getItem(APPEARANCE_KEY))); }
  catch { return { ...DEFAULT_APPEARANCE }; }
}

export function saveAppearance(storage, value) {
  try { storage.setItem(APPEARANCE_KEY, JSON.stringify(normalizeAppearance(value))); return true; }
  catch { return false; }
}

export function applyAppearance(value, root = document.documentElement, systemDark = matchMedia('(prefers-color-scheme: dark)').matches) {
  const preference = normalizeAppearance(value);
  const dark = preference.mode === 'dark' || (preference.mode === 'system' && systemDark);
  root.dataset.theme = dark ? 'dark' : 'light';
  for (const [name, color] of Object.entries(themeTokens(preference.accent, dark))) {
    root.style.setProperty(`--${name}`, color);
  }
}
