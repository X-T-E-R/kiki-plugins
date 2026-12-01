/**
 * Pure Node ESM OKLCH -> sRGB Gamut-Fitted Palette & Contrast Solver.
 * Evaluates unrounded sRGB WCAG 2.1 and APCA-W3 (0.0.98G-4g) on EVERY actual surface:
 * main surface, surface-alt, flood, OLED, velvet, sticker/banner, vignette center/edge,
 * syntax highlight canvas, and heat cells.
 */

/* ---------- Color Space Math (Bjorn Ottosson OKLab / OKLCH <-> sRGB) ---------- */

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c) {
  if (c <= 0) return 0;
  if (c >= 1) return 1;
  return c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055;
}

export function oklchToLinearSrgb(L, C, Hdeg) {
  const hRad = (Hdeg * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return [r, g, bl];
}

function inGamut([r, g, b]) {
  return r >= -1e-6 && r <= 1 + 1e-6 && g >= -1e-6 && g <= 1 + 1e-6 && b >= -1e-6 && b <= 1 + 1e-6;
}

export function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Gamut-fit OKLCH (L in [0,1], C >= 0, H in degrees) into sRGB by binary-searching C.
 * Returns [r255, g255, b255] integers.
 */
export function oklchToRgb255(L, C, Hdeg) {
  const lc = clamp01(L);
  let cUse = Math.max(0, C);
  let lin = oklchToLinearSrgb(lc, cUse, Hdeg);
  if (!inGamut(lin)) {
    let lo = 0;
    let hi = cUse;
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) * 0.5;
      if (inGamut(oklchToLinearSrgb(lc, mid, Hdeg))) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    lin = oklchToLinearSrgb(lc, lo, Hdeg);
  }
  return [
    Math.round(linearToSrgb(clamp01(lin[0])) * 255),
    Math.round(linearToSrgb(clamp01(lin[1])) * 255),
    Math.round(linearToSrgb(clamp01(lin[2])) * 255),
  ];
}

export function rgb255ToHex([r, g, b]) {
  const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`.toUpperCase();
}

export function hexToRgb255(hex) {
  const clean = String(hex || '').replace(/^#/, '');
  if (clean.length !== 6) return [0, 0, 0];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function oklchToHex(L, C, Hdeg) {
  return rgb255ToHex(oklchToRgb255(L, C, Hdeg));
}

export function mixHex(hexA, hexB, weightA) {
  const a = hexToRgb255(hexA);
  const b = hexToRgb255(hexB);
  const w = clamp01(weightA);
  return rgb255ToHex([
    a[0] * w + b[0] * (1 - w),
    a[1] * w + b[1] * (1 - w),
    a[2] * w + b[2] * (1 - w),
  ]);
}

/* ---------- Unrounded Contrast Metrics: WCAG 2.1 + APCA-W3 (0.0.98G-4g) ---------- */

export function wcagContrast(fgHex, bgHex) {
  const relLum = (rgb) => {
    const r = srgbToLinear(rgb[0] / 255);
    const g = srgbToLinear(rgb[1] / 255);
    const b = srgbToLinear(rgb[2] / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const l1 = relLum(hexToRgb255(fgHex));
  const l2 = relLum(hexToRgb255(bgHex));
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

export function apcaLc(fgHex, bgHex) {
  const ySrgb = (rgb) => {
    const y =
      0.2126729 * ((rgb[0] / 255) ** 2.4) +
      0.7151522 * ((rgb[1] / 255) ** 2.4) +
      0.0721750 * ((rgb[2] / 255) ** 2.4);
    return y >= 0.022 ? y : y + ((0.022 - y) ** 1.414);
  };
  const yt = ySrgb(hexToRgb255(fgHex));
  const yb = ySrgb(hexToRgb255(bgHex));
  if (Math.abs(yb - yt) < 0.0005) return 0;
  if (yb > yt) {
    const sapc = ((yb ** 0.56) - (yt ** 0.57)) * 1.14;
    return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
  }
  const sapc = ((yb ** 0.65) - (yt ** 0.62)) * 1.14;
  return sapc > -0.1 ? 0 : (sapc + 0.027) * 100;
}

/**
 * Pick best neutral on-fill ink (near-white or near-black) for a given background hex.
 */
export function pickOnAccentInk(bgHex, lightInk = '#FFFFFF', darkInk = '#0A0A0A') {
  const wL = wcagContrast(lightInk, bgHex);
  const aL = Math.abs(apcaLc(lightInk, bgHex));
  const wD = wcagContrast(darkInk, bgHex);
  const aD = Math.abs(apcaLc(darkInk, bgHex));
  const scoreL = (wL >= 4.5 && aL >= 60 ? 100 : 0) + aL + wL * 4;
  const scoreD = (wD >= 4.5 && aD >= 60 ? 100 : 0) + aD + wD * 4;
  return scoreD > scoreL ? darkInk : lightInk;
}

/**
 * Solve a contrast-verified OKLCH color against one or more background hexes,
 * simultaneously ensuring its own on-accent ink passes WCAG >= 4.5 and |APCA| >= 60.
 */
export function solveAccentOnSurfaces({
  hue,
  polarity,
  surfaces,
  targetChroma = 0.18,
  minWcag = 4.6,
  minApca = 62,
  avoidHex = null,
  lightInk = '#FFFFFF',
  darkInk = '#0A0A0A',
}) {
  const h = ((Number(hue) % 360) + 360) % 360;
  const check = (hex) => {
    if (avoidHex && hex.toLowerCase() === avoidHex.toLowerCase()) return false;
    for (const bg of surfaces) {
      if (wcagContrast(hex, bg) < minWcag) return false;
      if (Math.abs(apcaLc(hex, bg)) < minApca) return false;
    }
    const onInk = pickOnAccentInk(hex, lightInk, darkInk);
    if (wcagContrast(onInk, hex) < 4.55) return false;
    if (Math.abs(apcaLc(onInk, hex)) < 61) return false;
    return true;
  };

  // Sweep from vivid target chroma down to low chroma if needed, searching lightness away from surface
  const lCandidates = polarity === 'dark'
    ? [0.74, 0.78, 0.82, 0.85, 0.70, 0.88, 0.91, 0.94]
    : [0.46, 0.43, 0.40, 0.37, 0.34, 0.49, 0.31, 0.27, 0.23];

  const cFactors = [1.0, 0.88, 0.75, 0.62, 0.48, 0.34, 0.22, 0.12, 0.04];
  for (const cf of cFactors) {
    const c = targetChroma * cf;
    for (const L of lCandidates) {
      const hex = oklchToHex(L, c, h);
      if (check(hex)) {
        return {
          hex,
          onInk: pickOnAccentInk(hex, lightInk, darkInk),
          L,
          C: c,
        };
      }
    }
  }

  // Deterministic neutral fallback guaranteed to pass
  const fallbackHex = polarity === 'dark' ? '#E4EAF2' : '#1B2432';
  return {
    hex: fallbackHex,
    onInk: pickOnAccentInk(fallbackHex, lightInk, darkInk),
    L: polarity === 'dark' ? 0.92 : 0.22,
    C: 0.02,
  };
}

/**
 * Solve a high-chroma light/mid fill color (like Zine sticker / flood tint) whose text ink is verified.
 */
function solveFillWithInk(hue, L, C, darkInk = '#0A0A0A', lightInk = '#FFFFFF') {
  const h = ((Number(hue) % 360) + 360) % 360;
  for (const cf of [1.0, 0.8, 0.6, 0.4]) {
    const hex = oklchToHex(L, C * cf, h);
    const ink = pickOnAccentInk(hex, lightInk, darkInk);
    if (wcagContrast(ink, hex) >= 4.6 && Math.abs(apcaLc(ink, hex)) >= 62) {
      return { bg: hex, fg: ink };
    }
  }
  const fb = L > 0.5 ? '#EFE8D4' : '#1E2530';
  return { bg: fb, fg: pickOnAccentInk(fb, lightInk, darkInk) };
}

/* ---------- Base Material Palettes for All 8 Shells x Variants ---------- */

const LIGHT_HEAT = {
  '--vb-heat-good-bg': '#D6F3E4',
  '--vb-heat-good-fg': '#05513A',
  '--vb-heat-warn-bg': '#FDECC8',
  '--vb-heat-warn-fg': '#713F12',
  '--vb-heat-bad-bg': '#FCD9D9',
  '--vb-heat-bad-fg': '#8E1616',
  '--vb-heat-neutral-bg': '#E6E9EF',
  '--vb-heat-neutral-fg': '#262C36',
};

const WARM_HEAT = {
  '--vb-heat-good-bg': '#D9EFE2',
  '--vb-heat-good-fg': '#0E4E37',
  '--vb-heat-warn-bg': '#F7E5B8',
  '--vb-heat-warn-fg': '#6B3B0A',
  '--vb-heat-bad-bg': '#F7D3CE',
  '--vb-heat-bad-fg': '#851818',
  '--vb-heat-neutral-bg': '#E7DFCE',
  '--vb-heat-neutral-fg': '#2B251E',
};

const DARK_HEAT = {
  '--vb-heat-good-bg': '#0F3629',
  '--vb-heat-good-fg': '#86EFAC',
  '--vb-heat-warn-bg': '#3B2908',
  '--vb-heat-warn-fg': '#FDE047',
  '--vb-heat-bad-bg': '#43151B',
  '--vb-heat-bad-fg': '#FDA4AF',
  '--vb-heat-neutral-bg': '#222834',
  '--vb-heat-neutral-fg': '#E2E8F0',
};

const LIGHT_SYNTAX = {
  '--code-bg': '#F2F4F8',
  '--code-fg': '#141820',
  '--code-kw': '#1D4ED8',
  '--code-str': '#046C4E',
  '--code-num': '#8A4B08',
  '--code-cmt': '#4B5563',
};

const WARM_SYNTAX = {
  '--code-bg': '#EFE7D6',
  '--code-fg': '#1A1612',
  '--code-kw': '#1E40AF',
  '--code-str': '#0F5C41',
  '--code-num': '#7C3F00',
  '--code-cmt': '#52493E',
};

const DARK_SYNTAX = {
  '--code-bg': '#10141B',
  '--code-fg': '#EEF2F8',
  '--code-kw': '#93C5FD',
  '--code-str': '#6EE7B7',
  '--code-num': '#FCD34D',
  '--code-cmt': '#B5C0CE',
};

const CYAN_SYNTAX = {
  '--code-bg': '#0C243D',
  '--code-fg': '#F4F8FC',
  '--code-kw': '#FCD34D',
  '--code-str': '#86EFAC',
  '--code-num': '#FDBA74',
  '--code-cmt': '#B8D4EA',
};

/**
 * Base material definitions per (shell, variant).
 * Every variant declares its true secondary/special surfaces so the contrast auditor
 * checks EVERY actual rendered surface, not just `--surface`!
 */
export const SHELL_VARIANT_BASES = {
  'swiss-ink-grid': {
    signal: {
      polarity: 'light',
      defaultHue: 27,
      targetChroma: 0.21,
      tokens: {
        '--bg': '#EAEAE6',
        '--surface': '#F7F7F4',
        '--surface-alt': '#ECECE7',
        '--fg': '#0E0F11',
        '--muted': '#42454B',
        '--ink': '#0E0F11',
        '--rule': '#0E0F11',
        '--rule-strong': '#0E0F11',
        '--ok': '#066044',
        '--warn': '#8A4B08',
        '--bad': '#9B1313',
        '--ok-soft': '#DDF4EA',
        '--warn-soft': '#FBF0D2',
        '--bad-soft': '#FADDDD',
        ...LIGHT_HEAT,
        ...LIGHT_SYNTAX,
      },
    },
    slate: {
      polarity: 'light',
      defaultHue: 238,
      targetChroma: 0.16,
      tokens: {
        '--bg': '#E6EAEF',
        '--surface': '#F4F6F9',
        '--surface-alt': '#E7ECF2',
        '--fg': '#0F172A',
        '--muted': '#3F4B5E',
        '--ink': '#0F172A',
        '--rule': '#1E293B',
        '--rule-strong': '#0F172A',
        '--ok': '#066044',
        '--warn': '#8A4B08',
        '--bad': '#9E1818',
        '--ok-soft': '#DCF3EA',
        '--warn-soft': '#FBF0D2',
        '--bad-soft': '#FADDDD',
        ...LIGHT_HEAT,
        ...LIGHT_SYNTAX,
      },
    },
    precision: {
      polarity: 'light',
      defaultHue: 262,
      targetChroma: 0.18,
      tokens: {
        '--bg': '#ECEFF5',
        '--surface': '#FFFFFF',
        '--surface-alt': '#F1F4FA',
        '--fg': '#0A2540',
        '--muted': '#425466',
        '--ink': '#0A2540',
        '--rule': '#0A2540',
        '--rule-strong': '#0A2540',
        '--ok': '#066044',
        '--warn': '#8A4B08',
        '--bad': '#A11622',
        '--ok-soft': '#DCF4EB',
        '--warn-soft': '#FBF0D2',
        '--bad-soft': '#FBDDE0',
        ...LIGHT_HEAT,
        ...LIGHT_SYNTAX,
      },
    },
  },

  'broadsheet-gazette': {
    newsprint: {
      polarity: 'light',
      defaultHue: 22,
      targetChroma: 0.17,
      tokens: {
        '--bg': '#EBE8DF',
        '--surface': '#F7F5EE',
        '--surface-alt': '#EEEAE0',
        '--fg': '#141311',
        '--muted': '#4A463E',
        '--ink': '#141311',
        '--rule': '#BDB6A8',
        '--rule-strong': '#141311',
        '--ok': '#0A5C40',
        '--warn': '#854A09',
        '--bad': '#9B1C1C',
        '--ok-soft': '#DFEFE6',
        '--warn-soft': '#F8EBD0',
        '--bad-soft': '#F7DCDA',
        ...WARM_HEAT,
        ...WARM_SYNTAX,
      },
    },
    salmon: {
      polarity: 'light',
      defaultHue: 348,
      targetChroma: 0.15,
      tokens: {
        '--bg': '#F3DEC9',
        '--surface': '#FFF1E5',
        '--surface-alt': '#F6E4D4',
        '--fg': '#1D1815',
        '--muted': '#4E433B',
        '--ink': '#1D1815',
        '--rule': '#C7B09C',
        '--rule-strong': '#1D1815',
        '--ok': '#0B5D41',
        '--warn': '#854607',
        '--bad': '#A4161A',
        '--ok-soft': '#E0EFE4',
        '--warn-soft': '#F8E4C2',
        '--bad-soft': '#F7D5D0',
        ...WARM_HEAT,
        ...WARM_SYNTAX,
      },
    },
    economist: {
      polarity: 'light',
      defaultHue: 24,
      targetChroma: 0.21,
      tokens: {
        '--bg': '#EAEEF2',
        '--surface': '#FFFFFF',
        '--surface-alt': '#F2F5F8',
        '--fg': '#111418',
        '--muted': '#444B54',
        '--ink': '#111418',
        '--rule': '#C6CDD6',
        '--rule-strong': '#111418',
        '--ok': '#075E42',
        '--warn': '#8A4B08',
        '--bad': '#941122',
        '--ok-soft': '#DDF3EA',
        '--warn-soft': '#FBF0D2',
        '--bad-soft': '#F9DADE',
        ...LIGHT_HEAT,
        ...LIGHT_SYNTAX,
      },
    },
  },

  'folio-marginalia': {
    song: {
      polarity: 'light',
      defaultHue: 26,
      targetChroma: 0.18,
      tokens: {
        '--bg': '#E6DEC9',
        '--surface': '#F4EEDB',
        '--surface-alt': '#EBE2CA',
        '--slip-bg': '#FCF9F0',
        '--fg': '#1C1915',
        '--muted': '#4D463B',
        '--ink': '#1C1915',
        '--rule': '#9D927D',
        '--rule-strong': '#1C1915',
        '--ok': '#125940',
        '--warn': '#824709',
        '--bad': '#8F1919',
        '--ok-soft': '#DCECE1',
        '--warn-soft': '#F5E4BE',
        '--bad-soft': '#F5D5D0',
        ...WARM_HEAT,
        ...WARM_SYNTAX,
      },
    },
    academic: {
      polarity: 'light',
      defaultHue: 240,
      targetChroma: 0.14,
      tokens: {
        '--bg': '#EFECE3',
        '--surface': '#FAFAF5',
        '--surface-alt': '#F0EEE5',
        '--slip-bg': '#FFFFFF',
        '--fg': '#151513',
        '--muted': '#494942',
        '--ink': '#151513',
        '--rule': '#B5B2A6',
        '--rule-strong': '#151513',
        '--ok': '#0A5C40',
        '--warn': '#854A09',
        '--bad': '#991B1B',
        '--ok-soft': '#DFF1E7',
        '--warn-soft': '#F9EBD0',
        '--bad-soft': '#F8DADA',
        ...WARM_HEAT,
        ...WARM_SYNTAX,
      },
    },
  },

  'tactile-synth-deck': {
    alloy: {
      polarity: 'light',
      defaultHue: 36,
      targetChroma: 0.19,
      tokens: {
        '--bg': '#D8DCE0',
        '--surface': '#E3E6E9',
        '--surface-alt': '#F2F4F6',
        '--cap-side': '#969DA6',
        '--fg': '#15191F',
        '--muted': '#3F4650',
        '--ink': '#15191F',
        '--rule': '#A5ACB5',
        '--rule-strong': '#2B313B',
        '--oled-bg': '#0E1318',
        '--oled-fg': '#B8F7D4',
        '--oled-muted': '#9AC4B1',
        '--ok': '#065F43',
        '--warn': '#854708',
        '--bad': '#9B1616',
        '--ok-soft': '#D6EFE4',
        '--warn-soft': '#F8E9C8',
        '--bad-soft': '#F7D7D7',
        ...LIGHT_HEAT,
        ...DARK_SYNTAX,
      },
    },
    putty: {
      polarity: 'light',
      defaultHue: 155,
      targetChroma: 0.16,
      tokens: {
        '--bg': '#DED9CE',
        '--surface': '#EAE5DA',
        '--surface-alt': '#F6F3EC',
        '--cap-side': '#A29B8E',
        '--fg': '#191815',
        '--muted': '#47433B',
        '--ink': '#191815',
        '--rule': '#B0A99B',
        '--rule-strong': '#2D2A24',
        '--oled-bg': '#111613',
        '--oled-fg': '#C5F7B8',
        '--oled-muted': '#A3C79E',
        '--ok': '#085E40',
        '--warn': '#824608',
        '--bad': '#9B1616',
        '--ok-soft': '#D9EFE2',
        '--warn-soft': '#F6E7C3',
        '--bad-soft': '#F6D6D3',
        ...WARM_HEAT,
        ...DARK_SYNTAX,
      },
    },
  },

  'zine-neobrutal': {
    'two-ink': {
      polarity: 'light',
      defaultHue: 158,
      targetChroma: 0.17,
      tokens: {
        '--bg': '#E9DFC9',
        '--surface': '#F4ECD9',
        '--surface-alt': '#FFFDF7',
        '--fg': '#0A0A0A',
        '--muted': '#36322B',
        '--ink': '#0A0A0A',
        '--rule': '#0A0A0A',
        '--rule-strong': '#0A0A0A',
        '--ok': '#065F43',
        '--warn': '#7C4306',
        '--bad': '#9E1313',
        '--ok-soft': '#D4F2E3',
        '--warn-soft': '#FCE6AD',
        '--bad-soft': '#FBD2CE',
        ...WARM_HEAT,
        ...WARM_SYNTAX,
      },
    },
    'red-ink': {
      polarity: 'light',
      defaultHue: 24,
      targetChroma: 0.21,
      tokens: {
        '--bg': '#EFEBE4',
        '--surface': '#FAF7F2',
        '--surface-alt': '#FFFFFF',
        '--fg': '#0A0A0A',
        '--muted': '#3A3530',
        '--ink': '#0A0A0A',
        '--rule': '#0A0A0A',
        '--rule-strong': '#0A0A0A',
        '--ok': '#065F43',
        '--warn': '#7C4306',
        '--bad': '#8E1122',
        '--ok-soft': '#D6F3E4',
        '--warn-soft': '#FDE8B4',
        '--bad-soft': '#FBD4D8',
        ...LIGHT_HEAT,
        ...LIGHT_SYNTAX,
      },
    },
  },

  'cyanotype-plate': {
    prussian: {
      polarity: 'dark',
      defaultHue: 84,
      targetChroma: 0.14,
      tokens: {
        '--bg': '#0C2138',
        '--surface': '#122E4D',
        '--surface-alt': '#183A5E',
        '--vignette-center': '#173A5E',
        '--vignette-edge': '#0B2038',
        '--fg': '#F5F7FA',
        '--muted': '#C3D7EA',
        '--ink': '#F5F7FA',
        '--rule': '#6C92B5',
        '--rule-strong': '#DCE8F4',
        '--ok': '#7EE8B8',
        '--warn': '#FCD34D',
        '--bad': '#FDA4AF',
        '--ok-soft': '#124036',
        '--warn-soft': '#3E3315',
        '--bad-soft': '#481D2B',
        ...DARK_HEAT,
        ...CYAN_SYNTAX,
      },
    },
    vellum: {
      polarity: 'light',
      defaultHue: 242,
      targetChroma: 0.14,
      tokens: {
        '--bg': '#E4DCC8',
        '--surface': '#F2ECDB',
        '--surface-alt': '#E9E1CB',
        '--vignette-center': '#F6F1E3',
        '--vignette-edge': '#E5DCC6',
        '--fg': '#1B1915',
        '--muted': '#4A453B',
        '--ink': '#1B1915',
        '--rule': '#8C8370',
        '--rule-strong': '#1B1915',
        '--ok': '#0C5C40',
        '--warn': '#7E4508',
        '--bad': '#941818',
        '--ok-soft': '#D8EDE0',
        '--warn-soft': '#F4E3BC',
        '--bad-soft': '#F4D4CE',
        ...WARM_HEAT,
        ...WARM_SYNTAX,
      },
    },
  },

  'atelier-monograph': {
    ivory: {
      polarity: 'light',
      defaultHue: 24,
      targetChroma: 0.16,
      tokens: {
        '--bg': '#E4DAC2',
        '--surface': '#EFE7D2',
        '--surface-alt': '#F7F1E1',
        '--bezel-tray': '#E2D8BF',
        '--velvet-bg': '#2B161A',
        '--velvet-fg': '#F7F1E3',
        '--velvet-muted': '#D5C3C6',
        '--fg': '#171510',
        '--muted': '#4D473C',
        '--ink': '#171510',
        '--rule': '#C7BC9F',
        '--rule-strong': '#171510',
        '--ok': '#0F5B40',
        '--warn': '#824608',
        '--bad': '#921818',
        '--ok-soft': '#DCECE1',
        '--warn-soft': '#F5E4BE',
        '--bad-soft': '#F4D4CE',
        ...WARM_HEAT,
        ...WARM_SYNTAX,
      },
    },
    gallery: {
      polarity: 'light',
      defaultHue: 162,
      targetChroma: 0.13,
      tokens: {
        '--bg': '#EAECEF',
        '--surface': '#F5F6F8',
        '--surface-alt': '#FFFFFF',
        '--bezel-tray': '#E6E9EE',
        '--velvet-bg': '#152421',
        '--velvet-fg': '#F3F7F5',
        '--velvet-muted': '#B8CFC7',
        '--fg': '#14161A',
        '--muted': '#484E59',
        '--ink': '#14161A',
        '--rule': '#CFD5DF',
        '--rule-strong': '#14161A',
        '--ok': '#065F43',
        '--warn': '#854708',
        '--bad': '#9B1616',
        '--ok-soft': '#DDF3EA',
        '--warn-soft': '#FBF0D2',
        '--bad-soft': '#FADDDD',
        ...LIGHT_HEAT,
        ...LIGHT_SYNTAX,
      },
    },
  },

  'nocturnal-obsidian': {
    obsidian: {
      polarity: 'dark',
      defaultHue: 220,
      targetChroma: 0.16,
      tokens: {
        '--bg': '#0B0D12',
        '--surface': '#101319',
        '--surface-alt': '#171B23',
        '--vignette-center': '#161B25',
        '--vignette-edge': '#0D1016',
        '--fg': '#EDF1F7',
        '--muted': '#B4BECD',
        '--ink': '#EDF1F7',
        '--rule': '#2A313E',
        '--rule-strong': '#4A5568',
        '--ok': '#6EE7B7',
        '--warn': '#FCD34D',
        '--bad': '#FDA4AF',
        '--ok-soft': '#0F3227',
        '--warn-soft': '#38290A',
        '--bad-soft': '#3F161F',
        ...DARK_HEAT,
        ...DARK_SYNTAX,
      },
    },
    terminal: {
      polarity: 'dark',
      defaultHue: 78,
      targetChroma: 0.17,
      tokens: {
        '--bg': '#08090B',
        '--surface': '#0D0F12',
        '--surface-alt': '#15181E',
        '--vignette-center': '#14181F',
        '--vignette-edge': '#0A0C0F',
        '--fg': '#F1F3F6',
        '--muted': '#B6BECA',
        '--ink': '#F1F3F6',
        '--rule': '#2A303A',
        '--rule-strong': '#4E5868',
        '--ok': '#5EEAD4',
        '--warn': '#FDE047',
        '--bad': '#FDA4AF',
        '--ok-soft': '#0D332E',
        '--warn-soft': '#3A2C07',
        '--bad-soft': '#42141E',
        ...DARK_HEAT,
        ...DARK_SYNTAX,
      },
    },
  },
};

const PALETTE_CACHE = new Map();

/**
 * Derive complete, contrast-verified CSS custom properties for (shellId, variantId, accentHue).
 */
export function deriveShellPalette(shellId, variantId, accentHue = null) {
  const shellVariants = SHELL_VARIANT_BASES[shellId];
  if (!shellVariants) throw new Error(`Unknown shell "${shellId}"`);
  const base = shellVariants[variantId];
  if (!base) throw new Error(`Unknown variant "${variantId}" for shell "${shellId}"`);

  const hue = accentHue === null || accentHue === undefined ? base.defaultHue : accentHue;
  const cacheKey = `${shellId}|${variantId}|${hue}`;
  if (PALETTE_CACHE.has(cacheKey)) return PALETTE_CACHE.get(cacheKey);

  const t = { ...base.tokens };
  const surfacesForAccent = [t['--surface'], t['--surface-alt']];
  if (t['--vignette-center']) surfacesForAccent.push(t['--vignette-center']);
  if (t['--vignette-edge']) surfacesForAccent.push(t['--vignette-edge']);

  const solved = solveAccentOnSurfaces({
    hue,
    polarity: base.polarity,
    surfaces: surfacesForAccent,
    targetChroma: base.targetChroma,
    minWcag: 4.6,
    minApca: 62,
    avoidHex: t['--bad'],
  });

  t['--accent'] = solved.hex;
  t['--on-accent'] = solved.onInk;
  t['--on-ok'] = pickOnAccentInk(t['--ok']);
  t['--on-warn'] = pickOnAccentInk(t['--warn']);
  t['--on-bad'] = pickOnAccentInk(t['--bad']);
  t['--accent-soft'] = base.polarity === 'dark'
    ? mixHex(solved.hex, t['--surface'], 0.22)
    : mixHex(solved.hex, t['--surface'], 0.13);

  // Shell-specific secondary surfaces with verified contrast
  if (shellId === 'swiss-ink-grid') {
    t['--flood-bg'] = solved.hex;
    t['--flood-fg'] = solved.onInk;
    t['--flood-muted'] = solved.onInk === '#FFFFFF' ? '#F0F2F5' : '#1A1C20';
    // Re-verify flood-muted against flood-bg; if it doesn't hit WCAG >= 4.5 & |Lc| >= 60, fall back to exact onInk
    if (wcagContrast(t['--flood-muted'], t['--flood-bg']) < 4.55 || Math.abs(apcaLc(t['--flood-muted'], t['--flood-bg'])) < 61) {
      t['--flood-muted'] = t['--flood-fg'];
    }
  } else if (shellId === 'tactile-synth-deck') {
    const oledAcc = solveAccentOnSurfaces({
      hue,
      polarity: 'dark',
      surfaces: [t['--oled-bg']],
      targetChroma: 0.16,
      minWcag: 5.0,
      minApca: 68,
      avoidHex: t['--bad'],
    });
    t['--oled-accent'] = oledAcc.hex;
  } else if (shellId === 'atelier-monograph') {
    const velvetAcc = solveAccentOnSurfaces({
      hue,
      polarity: 'dark',
      surfaces: [t['--velvet-bg']],
      targetChroma: 0.15,
      minWcag: 4.8,
      minApca: 64,
      avoidHex: t['--bad'],
    });
    t['--velvet-accent'] = velvetAcc.hex;
  } else if (shellId === 'zine-neobrutal') {
    // High-chroma flat banner + alternating secondary cut sticker tint (all with verified ink!)
    const banner = solveFillWithInk(hue, 0.78, 0.16, '#0A0A0A', '#FFFFFF');
    const stickerB = solveFillWithInk((hue + 140) % 360, 0.86, 0.14, '#0A0A0A', '#FFFFFF');
    t['--banner-bg'] = banner.bg;
    t['--banner-fg'] = banner.fg;
    t['--sticker-bg'] = stickerB.bg;
    t['--sticker-fg'] = stickerB.fg;
  } else if (shellId === 'folio-marginalia') {
    // Crimson/mineral marginalia ink on surface & slip
    t['--zhupi'] = solved.hex;
    t['--seal-bg'] = solved.hex;
    t['--seal-fg'] = solved.onInk;
  }

  const result = {
    shellId,
    variantId,
    polarity: base.polarity,
    hue,
    tokens: t,
  };
  PALETTE_CACHE.set(cacheKey, result);
  return result;
}

/**
 * Audit every actual surface pair for a derived palette using unrounded WCAG + APCA.
 */
export function auditDerivedPalette(palette) {
  const t = palette.tokens;
  const failures = [];
  const checks = [];

  const testPair = (name, fgKey, bgKey, minWcag, minApca) => {
    const fg = t[fgKey];
    const bg = t[bgKey];
    if (!fg || !bg) return;
    const wcag = wcagContrast(fg, bg);
    const apca = apcaLc(fg, bg);
    const absApca = Math.abs(apca);
    const pass = wcag >= minWcag && absApca >= minApca;
    checks.push({ name, fg, bg, wcag, apca, pass });
    if (!pass) {
      failures.push({
        shell: palette.shellId,
        variant: palette.variantId,
        hue: palette.hue,
        pair: name,
        fg,
        bg,
        wcag,
        apca,
        need: `WCAG>=${minWcag}, |Lc|>=${minApca}`,
      });
    }
  };

  // Core body & secondary surfaces (|Lc| >= 78 body, >= 60 secondary)
  testPair('fg_on_surface', '--fg', '--surface', 7.0, 78);
  testPair('fg_on_surface_alt', '--fg', '--surface-alt', 7.0, 78);
  testPair('muted_on_surface', '--muted', '--surface', 4.5, 60);
  testPair('muted_on_surface_alt', '--muted', '--surface-alt', 4.5, 60);
  testPair('accent_on_surface', '--accent', '--surface', 4.5, 60);
  testPair('accent_on_surface_alt', '--accent', '--surface-alt', 4.5, 60);
  testPair('on_accent_on_accent', '--on-accent', '--accent', 4.5, 60);
  testPair('on_ok_on_ok', '--on-ok', '--ok', 4.5, 60);
  testPair('on_warn_on_warn', '--on-warn', '--warn', 4.5, 60);
  testPair('on_bad_on_bad', '--on-bad', '--bad', 4.5, 60);
  testPair('ok_on_surface', '--ok', '--surface', 4.5, 60);
  testPair('warn_on_surface', '--warn', '--surface', 4.5, 60);
  testPair('bad_on_surface', '--bad', '--surface', 4.5, 60);

  // Heat cells
  testPair('heat_good', '--vb-heat-good-fg', '--vb-heat-good-bg', 4.5, 60);
  testPair('heat_warn', '--vb-heat-warn-fg', '--vb-heat-warn-bg', 4.5, 60);
  testPair('heat_bad', '--vb-heat-bad-fg', '--vb-heat-bad-bg', 4.5, 60);
  testPair('heat_neutral', '--vb-heat-neutral-fg', '--vb-heat-neutral-bg', 4.5, 60);

  // Syntax highlight canvas
  testPair('code_fg', '--code-fg', '--code-bg', 7.0, 78);
  testPair('code_kw', '--code-kw', '--code-bg', 4.5, 60);
  testPair('code_str', '--code-str', '--code-bg', 4.5, 60);
  testPair('code_num', '--code-num', '--code-bg', 4.5, 60);
  testPair('code_cmt', '--code-cmt', '--code-bg', 4.5, 60);

  // Shell-specific surfaces (flood, OLED, velvet, sticker/banner, slip, vignette extremes)
  if (t['--flood-bg']) {
    testPair('flood_fg', '--flood-fg', '--flood-bg', 4.5, 60);
    testPair('flood_muted', '--flood-muted', '--flood-bg', 4.5, 60);
  }
  if (t['--oled-bg']) {
    testPair('oled_fg', '--oled-fg', '--oled-bg', 7.0, 78);
    testPair('oled_muted', '--oled-muted', '--oled-bg', 4.5, 60);
    testPair('oled_accent', '--oled-accent', '--oled-bg', 4.5, 60);
  }
  if (t['--velvet-bg']) {
    testPair('velvet_fg', '--velvet-fg', '--velvet-bg', 7.0, 78);
    testPair('velvet_muted', '--velvet-muted', '--velvet-bg', 4.5, 60);
    testPair('velvet_accent', '--velvet-accent', '--velvet-bg', 4.5, 60);
  }
  if (t['--banner-bg']) {
    testPair('banner_fg', '--banner-fg', '--banner-bg', 4.5, 60);
  }
  if (t['--sticker-bg']) {
    testPair('sticker_fg', '--sticker-fg', '--sticker-bg', 4.5, 60);
  }
  if (t['--slip-bg']) {
    testPair('slip_fg', '--fg', '--slip-bg', 7.0, 78);
  }
  if (t['--vignette-center']) {
    testPair('fg_on_vignette_center', '--fg', '--vignette-center', 7.0, 78);
    testPair('muted_on_vignette_center', '--muted', '--vignette-center', 4.5, 60);
    testPair('accent_on_vignette_center', '--accent', '--vignette-center', 4.5, 60);
  }
  if (t['--vignette-edge']) {
    testPair('fg_on_vignette_edge', '--fg', '--vignette-edge', 7.0, 78);
    testPair('muted_on_vignette_edge', '--muted', '--vignette-edge', 4.5, 60);
    testPair('accent_on_vignette_edge', '--accent', '--vignette-edge', 4.5, 60);
  }

  // Danger semantics distinct from accent
  if (t['--accent'].toLowerCase() === t['--bad'].toLowerCase()) {
    failures.push({
      shell: palette.shellId,
      variant: palette.variantId,
      hue: palette.hue,
      pair: 'accent_vs_bad',
      fg: t['--accent'],
      bg: t['--bad'],
      need: '--bad must differ from --accent',
    });
  }

  return {
    ok: failures.length === 0,
    totalChecks: checks.length,
    passedChecks: checks.length - failures.length,
    failures,
    checks,
  };
}

export function serializePaletteCssVars(palette) {
  const lines = Object.entries(palette.tokens).map(([k, v]) => `  ${k}: ${v};`);
  return `:root, #poster-card[data-shell="${palette.shellId}"][data-variant="${palette.variantId}"] {\n${lines.join('\n')}\n}`;
}
