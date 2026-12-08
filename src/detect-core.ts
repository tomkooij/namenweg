// Kern van de detectie zonder afhankelijkheid van de browser (testbaar in Node).
import type { Box, BoxKind, PrintedAnchor, Rot, Settings, SlimFrame } from './types';

export interface OcrWord {
  text: string;
  conf: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  line: number;
}

/** Minimale vorm van ImageData (RGBA). */
export interface ImageLike {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

export type Kind = Exclude<BoxKind, 'handmatig'> | 'stop';

export interface Phrase {
  kind: Kind;
  tokens: string[];
  joined: string;
}

export interface Label {
  kind: Kind;
  text: string;
  conf: number;
  /** Robuuste regelhoogte van het label in pixels. */
  h: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PxRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface DetectResult {
  /** Rechtop staat duidelijk leesbare gedrukte tekst: pagina is zeker niet gedraaid. */
  upright?: boolean;
  /** Vingerafdruk van de rechtop gelezen gedrukte tekst (zie printedWords). */
  printed?: string[];
  /** Plekken van die woorden (zie printedAnchors). */
  printedPos?: PrintedAnchor[];
  /** Plek van het kopwoord (genormaliseerd), zie findKop. */
  kop?: { x: number; y: number; w: number; h: number };
  /** Slanke kaders bovenaan (genormaliseerd); ok = bevestigd als naamkader. */
  frames?: SlimFrame[];
  boxes: Box[];
  note: string;
  rotation: Rot;
  labels: string[];
}

export function norm(s: string) {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/rn/g, 'm')
    .replace(/[^a-z0-9]/g, '');
}

function lev(a: string, b: string, max: number) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    let rowMin = prev[0];
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
      rowMin = Math.min(rowMin, prev[j]);
    }
    if (rowMin > max) return max + 1;
  }
  return prev[b.length];
}

/**
 * Vergelijk een OCR-woord met een trefwoord. Exacte match altijd; kleine OCR-fouten alleen bij
 * langere woorden én voldoende zekerheid, zodat "nam!" of "Ame" niet als "naam" tellen.
 */
function fuzzy(word: string, tok: string, conf: number, loose: boolean) {
  if (word === tok) return true;
  if (!loose) return false;
  // Afgekapt woord ("kandid" voor "kandidaat") bij hoge zekerheid
  if (word.length >= 6 && tok.length - word.length <= 3 && tok.startsWith(word) && conf >= 80) return true;
  if (tok.length < 5 || conf < 55) return false;
  if (word.length < tok.length - 1) return false;
  const max = tok.length >= 10 ? 2 : 1;
  return lev(word, tok, max) <= max;
}

export function parsePhrases(s: Settings): Phrase[] {
  const out: Phrase[] = [];
  const add = (kind: Kind, list: string, enabled = true) => {
    if (!enabled) return;
    for (const raw of list.split(/[,;\n]/)) {
      const tokens = raw.trim().split(/\s+/).map(norm).filter(Boolean);
      if (tokens.length) out.push({ kind, tokens, joined: tokens.join('') });
    }
  };
  add('naam', s.kwNaam);
  add('nummer', s.kwNummer, s.detectNummer);
  add('klas', s.kwKlas, s.detectKlas);
  add('stop', s.kwStop);
  // Langste zinnen eerst, zodat "naam kandidaat" wint van "naam".
  out.sort((a, b) => b.tokens.length - a.tokens.length || b.joined.length - a.joined.length);
  return out;
}

/**
 * Regelhoogte van een label. Een woordvak kan opgeblazen zijn doordat de OCR er een lijn of
 * hokje bij trekt; daarom het kleinste woord, gecorrigeerd voor woorden zonder stokken.
 */
function labelHeight(ws: OcrWord[]) {
  const hs = ws.map((w) => {
    const hgt = w.y1 - w.y0;
    return /[A-Zbdfhklt0-9]/.test(w.text) ? hgt : hgt * 1.35;
  });
  return Math.max(8, Math.min(...hs));
}

/** Zoek labels in OCR-woorden. */
export function findLabels(words: OcrWord[], phrases: Phrase[]): Label[] {
  const byLine = new Map<number, OcrWord[]>();
  for (const w of words) {
    if (!w.text.trim()) continue;
    const arr = byLine.get(w.line) ?? [];
    arr.push(w);
    byLine.set(w.line, arr);
  }
  const labels: Label[] = [];
  for (const raw of byLine.values()) {
    raw.sort((a, b) => a.x0 - b.x0);
    // Label en waarde aan elkaar geplakt ("Naam:Fatima"): splits op de dubbele punt.
    const line: OcrWord[] = [];
    for (const w of raw) {
      const m = /^([^:]{3,}):(.+)$/.exec(w.text);
      if (m && norm(m[2]).length >= 2) {
        const cut = w.x0 + ((w.x1 - w.x0) * (m[1].length + 1)) / w.text.length;
        line.push({ ...w, text: m[1] + ':', x1: cut }, { ...w, text: m[2], x0: cut });
      } else line.push(w);
    }
    const n = line.map((w) => norm(w.text));
    let i = 0;
    while (i < line.length) {
      let matched: { p: Phrase; len: number } | null = null;
      // Eerst exacte treffers (zodat "Examen" niet als "Examenvak" telt), dan pas met OCR-fouten.
      for (const loose of [false, true]) {
        for (const p of phrases) {
          // Meerdere woorden achter elkaar
          if (i + p.tokens.length <= line.length && p.tokens.every((t, j) => fuzzy(n[i + j], t, line[i + j].conf, loose))) {
            matched = { p, len: p.tokens.length };
            break;
          }
          // Of aan elkaar geschreven ("Naamkandidaat:")
          if (p.tokens.length > 1 && fuzzy(n[i], p.joined, line[i].conf, loose)) {
            matched = { p, len: 1 };
            break;
          }
        }
        if (matched) break;
      }
      if (!matched) {
        i++;
        continue;
      }
      const ws = line.slice(i, i + matched.len);
      // Afgekapt herkend label ("kandid" i.p.v. "kandidaat:") doortrekken tot de volle lengte,
      // zodat het vak niet midden in het label begint.
      const lastWord = ws[ws.length - 1];
      const lastTok = matched.len === 1 && matched.p.tokens.length > 1 ? matched.p.joined : matched.p.tokens[matched.p.tokens.length - 1];
      const lastNorm = norm(lastWord.text);
      let extra = 0;
      if (lastNorm.length > 0 && lastTok.length > lastNorm.length) extra = ((lastWord.x1 - lastWord.x0) / lastNorm.length) * (lastTok.length - lastNorm.length + 0.5);
      const conf = ws.reduce((a, w) => a + w.conf, 0) / ws.length;
      const lbl: Label = {
        kind: matched.p.kind,
        text: ws.map((w) => w.text).join(' '),
        conf,
        h: labelHeight(ws),
        x0: Math.min(...ws.map((w) => w.x0)),
        y0: Math.min(...ws.map((w) => w.y0)),
        x1: Math.max(...ws.map((w) => w.x1)) + extra,
        y1: Math.max(...ws.map((w) => w.y1)),
      };
      // Een label moet "los" staan: eerste woord op de regel, of een duidelijk gat ervoor,
      // of eindigen op een dubbele punt. Zo voorkomen we treffers in lopende tekst
      // ("Geef de naam van de stof…").
      const h = Math.max(6, lbl.y1 - lbl.y0);
      const prev = line[i - 1];
      const standalone = !prev || lbl.x0 - prev.x1 > 1.5 * h || /[:.]$/.test(prev.text);
      const colon = /:\s*$/.test(ws[ws.length - 1].text) || (line[i + matched.len]?.text.trim() === ':');
      const ok = matched.p.kind === 'stop' || ((standalone || colon) && conf >= 35);
      if (ok) labels.push(lbl);
      i += matched.len;
    }
  }
  return labels;
}

/** Inktmasker (verkleind met factor s) voor snel zoeken naar handschrift en lijnen. */
export class InkMask {
  readonly w: number;
  readonly h: number;
  readonly m: Uint8Array;
  constructor(
    img: ImageLike,
    readonly s: number,
  ) {
    const W = img.width;
    const H = img.height;
    this.w = Math.ceil(W / s);
    this.h = Math.ceil(H / s);
    this.m = new Uint8Array(this.w * this.h);
    const d = img.data;
    // Inkt bepalen op een licht vervaagd beeld (gemiddelde van 2s×2s pixels): grijs gerasterde
    // voorgedrukte tekst valt dan weg, pen en potlood blijven donker.
    const k = s; // halve venstergrootte
    for (let my = 0; my < this.h; my++) {
      const yc = my * s;
      const ya = Math.max(0, yc - k + 1);
      const yb = Math.min(H - 1, yc + k);
      for (let mx = 0; mx < this.w; mx++) {
        const xc = mx * s;
        const xa = Math.max(0, xc - k + 1);
        const xb = Math.min(W - 1, xc + k);
        let r = 0,
          g = 0,
          b = 0,
          n = 0;
        for (let y = ya; y <= yb; y++) {
          let i = (y * W + xa) * 4;
          for (let x = xa; x <= xb; x++, i += 4) {
            r += d[i];
            g += d[i + 1];
            b += d[i + 2];
            n++;
          }
        }
        r /= n;
        g /= n;
        b /= n;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const ink =
          lum < 150 ||
          (b > r + 18 && b > g + 6 && lum < 232) || // blauwe pen (ook dunne, lichte streken)
          (r > g + 45 && r > b + 45 && lum < 210); // rode pen
        if (ink) this.m[my * this.w + mx] = 1;
      }
    }
  }

  /** Aantal inktpixels in rechthoek (pixels van het originele canvas). */
  count(r: PxRect) {
    const s = this.s;
    let c = 0;
    const x0 = Math.max(0, Math.floor(r.x0 / s));
    const x1 = Math.min(this.w - 1, Math.floor(r.x1 / s));
    const y0 = Math.max(0, Math.floor(r.y0 / s));
    const y1 = Math.min(this.h - 1, Math.floor(r.y1 / s));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) c += this.m[y * this.w + x];
    return c;
  }

  /** Fractie inkt op een horizontale (dir 'h') of verticale lijn, beste van een smalle band. */
  private lineDensity(fixed: number, from: number, to: number, dir: 'h' | 'v', band: number) {
    const s = this.s;
    const f0 = Math.floor(fixed / s);
    const a = Math.max(0, Math.floor(from / s));
    const b = Math.min((dir === 'h' ? this.w : this.h) - 1, Math.floor(to / s));
    if (b <= a) return 0;
    let best = 0;
    for (let k = -band; k <= band; k++) {
      const f = f0 + k;
      if (f < 0 || f >= (dir === 'h' ? this.h : this.w)) continue;
      let c = 0;
      for (let t = a; t <= b; t++) c += dir === 'h' ? this.m[f * this.w + t] : this.m[t * this.w + f];
      best = Math.max(best, c / (b - a + 1));
    }
    return best;
  }

  /** Meest linkse kolom (in pixels) met inkt binnen de rechthoek, of null. */
  firstInkX(r: PxRect): number | null {
    const s = this.s;
    const x0 = Math.max(0, Math.floor(r.x0 / s));
    const x1 = Math.min(this.w - 1, Math.floor(r.x1 / s));
    const y0 = Math.max(0, Math.floor(r.y0 / s));
    const y1 = Math.min(this.h - 1, Math.floor(r.y1 / s));
    for (let x = x0; x <= x1; x++) {
      let c = 0;
      for (let y = y0; y <= y1; y++) c += this.m[y * this.w + x];
      if (c >= 2) return x * s;
    }
    return null;
  }

  /** Lijkt de rechthoek op een getekend invulhokje (inkt langs minstens 3 van de 4 randen)? */
  isFrame(r: PxRect, h: number) {
    if (r.x1 - r.x0 < 2.5 * h || r.y1 - r.y0 < 1.2 * h) return false;
    const band = 3;
    const edges = [
      this.lineDensity(r.y0 + this.s, r.x0, r.x1, 'h', band),
      this.lineDensity(r.y1 - this.s, r.x0, r.x1, 'h', band),
      this.lineDensity(r.x0 + this.s, r.y0, r.y1, 'v', band),
      this.lineDensity(r.x1 - this.s, r.y0, r.y1, 'v', band),
    ];
    return edges.filter((d) => d >= 0.35).length >= 3;
  }

  /**
   * Flood-fill vanaf alle inktpixels in `seed`, alleen binnen `win`.
   * Geeft de omsluitende rechthoek van alle bereikte inkt, of null.
   */
  grow(seed: PxRect, win: PxRect): PxRect | null {
    const s = this.s;
    const wx0 = Math.max(0, Math.floor(win.x0 / s));
    const wx1 = Math.min(this.w - 1, Math.floor(win.x1 / s));
    const wy0 = Math.max(0, Math.floor(win.y0 / s));
    const wy1 = Math.min(this.h - 1, Math.floor(win.y1 / s));
    const sx0 = Math.max(wx0, Math.floor(seed.x0 / s));
    const sx1 = Math.min(wx1, Math.floor(seed.x1 / s));
    const sy0 = Math.max(wy0, Math.floor(seed.y0 / s));
    const sy1 = Math.min(wy1, Math.floor(seed.y1 / s));
    if (sx1 < sx0 || sy1 < sy0) return null;
    const ww = wx1 - wx0 + 1;
    const seen = new Uint8Array(ww * (wy1 - wy0 + 1));
    const stack: number[] = [];
    for (let y = sy0; y <= sy1; y++)
      for (let x = sx0; x <= sx1; x++)
        if (this.m[y * this.w + x]) {
          const k = (y - wy0) * ww + (x - wx0);
          if (!seen[k]) {
            seen[k] = 1;
            stack.push(x, y);
          }
        }
    if (!stack.length) return null;
    let bx0 = Infinity,
      by0 = Infinity,
      bx1 = -Infinity,
      by1 = -Infinity;
    while (stack.length) {
      const y = stack.pop()!;
      const x = stack.pop()!;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < wx0 || nx > wx1 || ny < wy0 || ny > wy1) continue;
          if (!this.m[ny * this.w + nx]) continue;
          const k = (ny - wy0) * ww + (nx - wx0);
          if (seen[k]) continue;
          seen[k] = 1;
          stack.push(nx, ny);
        }
    }
    return { x0: bx0 * s, y0: by0 * s, x1: (bx1 + 1) * s, y1: (by1 + 1) * s };
  }
}

/**
 * Groei vanaf `seed` en blijf daarna naar rechts (en links) uitbreiden zolang er binnen
 * `gap` pixels nieuwe inkt staat: zo worden losse woorden van een naam samen gepakt.
 */
function growChain(mask: InkMask, seed: PxRect, win: PxRect, gap: number, limitX = win.x1): PxRect | null {
  const first = mask.grow(seed, win);
  if (!first) return null;
  let acc: PxRect = first;
  for (let iter = 0; iter < 30; iter++) {
    const yMid0 = seed.y0;
    const yMid1 = seed.y1;
    const nextR: PxRect = { x0: acc.x1, y0: yMid0, x1: Math.min(limitX, acc.x1 + gap), y1: yMid1 };
    const nextL: PxRect = { x0: Math.max(win.x0, acc.x0 - gap), y0: yMid0, x1: acc.x0, y1: yMid1 };
    const more = union(nextR.x1 > nextR.x0 ? mask.grow(nextR, win) : null, nextL.x1 > nextL.x0 && nextL.x0 >= seed.x0 ? mask.grow(nextL, win) : null);
    const u: PxRect = union(acc, more)!;
    if (u.x0 === acc.x0 && u.x1 === acc.x1 && u.y0 === acc.y0 && u.y1 === acc.y1) break;
    acc = u;
  }
  return acc;
}

const union = (a: PxRect | null, b: PxRect | null): PxRect | null =>
  !a ? b : !b ? a : { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };

const overlapY = (a: PxRect, b: PxRect) => Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

/** Bepaal de te verwijderen gebieden (in pixels) bij de gevonden labels. */
export function regionsFor(labels: Label[], mask: InkMask, W: number, H: number, pad: number) {
  const result: { kind: BoxKind; rect: PxRect; label: string; conf: number; anchor: { x: number; y: number } }[] = [];
  const personal = labels.filter((l) => l.kind !== 'stop');
  for (const L of personal) {
    const h = L.h;
    const maxRight = L.kind === 'naam' ? 36 * h : L.kind === 'nummer' ? 16 * h : 12 * h;
    // Rechtergrens: volgend label op dezelfde regel.
    let right = Math.min(W, L.x1 + maxRight);
    for (const o of labels) {
      if (o === L) continue;
      if (o.x0 > L.x1 && overlapY(o, L) > 0.4 * h) right = Math.min(right, o.x0 - 0.3 * h);
    }
    const parts: PxRect[] = [];

    // Onder het label: invulhokje (bv. "Examen no." met een kader eronder).
    let below: PxRect | null = null;
    if (L.kind !== 'naam') {
      const win: PxRect = { x0: L.x0 - 1.5 * h, y0: L.y1 + 0.1 * h, x1: L.x0 + 14 * h, y1: L.y1 + 5 * h };
      // Niet verder dan het volgende label op die hoogte (bv. "Datum:").
      for (const o of labels) {
        if (o === L) continue;
        if (o.x0 > L.x0 + 2 * h && overlapY(o, win) > 0.3 * (o.y1 - o.y0)) win.x1 = Math.min(win.x1, o.x0 - 0.3 * h);
      }
      const base: PxRect = { x0: L.x0 - 0.3 * h, y0: L.y1 + 0.3 * h, x1: Math.min(win.x1, Math.max(L.x1, L.x0 + 6 * h)), y1: L.y1 + 3.5 * h };
      if (base.x1 > base.x0 && mask.count(base) > 6) below = growChain(mask, base, win, 2 * h);
    }

    if (below && mask.isFrame(below, h)) {
      parts.push(below);
    } else if (right - L.x1 > 1.5 * h) {
      // Rechts van het label
      const base: PxRect = { x0: L.x1 + 0.15 * h, y0: L.y0 - (L.kind === 'naam' ? 1.5 : 1.2) * h, x1: right, y1: L.y1 + 0.5 * h };
      // Handschrift mag een stukje over een volgend label heen doorlopen, en hoge
      // hoofdletters/krullen steken vaak ver boven de regel uit.
      const win: PxRect = { x0: L.x0 - 1 * h, y0: L.y0 - 4 * h, x1: Math.min(W, right + 6 * h), y1: L.y1 + 1.6 * h };
      // Een ingevulde waarde begint vlak na het label; inkt verderop hoort bij iets anders.
      // Bij een naam mag het gat groter zijn (label half herkend, naam ver naar rechts geschreven).
      let seed: PxRect = { ...base, x1: Math.min(right, L.x1 + 4 * h) };
      if (L.kind === 'naam') {
        const first = mask.firstInkX({ ...base, x1: Math.min(right, L.x1 + 18 * h) });
        if (first !== null) seed = { ...base, x0: first, x1: Math.min(right, first + 2 * h) };
      }
      const grown = growChain(mask, seed, win, (L.kind === 'naam' ? 6 : 2.5) * h, right);
      if (L.kind === 'naam') {
        // Naamveld altijd verwijderen (ook als leeg), inclusief uitlopend handschrift.
        // Basisvak tot waar inkt staat + marge, maar minstens 22×h breed (ruim: een leeg
        // stuk kopregel wegpoetsen kan geen kwaad, een half naamvak wel).
        const ink = grown ? Math.max(grown.x1 + 1.5 * h, L.x1 + 24 * h) : L.x1 + 24 * h;
        // Basisvak loopt van label tot (ruim) einde naam, zodat ook iets tussen label en naam weg is.
        parts.push(union({ ...base, x1: Math.min(right, ink) }, grown)!);
      } else if (grown && mask.count(seed) > 4) {
        parts.push(union({ ...base, x1: Math.min(right, grown.x1 + h) }, grown)!);
      }
    }
    // Rechts niets gevonden: dan toch wat er onder staat.
    if (!parts.length && below) parts.push(below);

    for (const p of parts) {
      const r: PxRect = {
        x0: Math.max(0, p.x0 - pad * h),
        y0: Math.max(0, p.y0 - pad * h),
        x1: Math.min(W, p.x1 + pad * h),
        y1: Math.min(H, p.y1 + pad * h),
      };
      result.push({ kind: L.kind as BoxKind, rect: r, label: L.text, conf: L.conf, anchor: { x: L.x0, y: L.y0 } });
    }
  }
  return result;
}

/** Rechthoek uit gedraaid canvas terugrekenen naar het origineel (W×H). */
export function unrotate(rc: PxRect, r: Rot, W: number, H: number): PxRect {
  switch (r) {
    case 90:
      return { x0: rc.y0, x1: rc.y1, y0: H - rc.x1, y1: H - rc.x0 };
    case 270:
      return { x0: W - rc.y1, x1: W - rc.y0, y0: rc.x0, y1: rc.x1 };
    case 180:
      return { x0: W - rc.x1, x1: W - rc.x0, y0: H - rc.y1, y1: H - rc.y0 };
    default:
      return rc;
  }
}

export function mergeBoxes(boxes: Box[]): Box[] {
  // Overlappende vakken van dezelfde soort samenvoegen.
  const out: Box[] = [];
  for (const b of boxes) {
    const hit = out.find(
      (o) => o.kind === b.kind && o.x < b.x + b.w && b.x < o.x + o.w && o.y < b.y + b.h && b.y < o.y + o.h,
    );
    if (hit) {
      const x0 = Math.min(hit.x, b.x);
      const y0 = Math.min(hit.y, b.y);
      hit.w = Math.max(hit.x + hit.w, b.x + b.w) - x0;
      hit.h = Math.max(hit.y + hit.h, b.y + b.h) - y0;
      hit.x = x0;
      hit.y = y0;
    } else out.push({ ...b });
  }
  return out;
}


const overlapArea = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

export interface PeerPage {
  wPt: number;
  hPt: number;
  boxes: Box[];
}

/**
 * Vangnet: op formulieren met een vaste kop (naam, nummer, …) mist de OCR soms één label.
 * Als een pagina minstens één automatisch vak heeft dat op dezelfde plek staat als op een andere
 * pagina, worden de vakken die daar wél gevonden zijn (verschoven met hetzelfde verschil) aangevuld.
 * Geeft de toegevoegde vakken terug (nog zonder id).
 */
export function completeFromPeers(pages: PeerPage[], tol = 0.03): { page: PeerPage; box: Omit<Box, 'id'> }[] {
  const added: { page: PeerPage; box: Omit<Box, 'id'> }[] = [];
  // Losse naamtreffers zijn geen betrouwbaar ankerpunt (kunnen overal op de pagina staan).
  const auto = (p: PeerPage) => p.boxes.filter((b) => b.source === 'auto' && b.kind !== 'handmatig' && !isNameHit(b));
  const sameShape = (a: PeerPage, b: PeerPage) => Math.abs(a.wPt / a.hPt - b.wPt / b.hPt) < 0.02;
  for (const q of pages) {
    const qa = auto(q);
    if (!qa.length) continue;
    // Per ontbrekende soort: vereniging van voorspellingen uit alle passende andere pagina's.
    const collected = new Map<BoxKind, { x0: number; y0: number; x1: number; y1: number; rot: Rot }[]>();
    for (const p of pages) {
      if (p === q || !sameShape(p, q)) continue;
      const pa = auto(p);
      if (pa.length < 2) continue;
      // Ankers: zelfde soort, ongeveer zelfde positie (linkerbovenhoek)
      let best: { dx: number; dy: number } | null = null;
      for (const qb of qa)
        for (const pb of pa) {
          if (qb.kind !== pb.kind || qb.rot !== pb.rot) continue;
          // Verticaal moet het kloppen; horizontaal mag het vak anders beginnen (label half
          // herkend). Bij een groot horizontaal verschil niet horizontaal verschuiven.
          // Liefst verankeren op het gedrukte label (stabiel), anders op het vak zelf.
          const useLabel = qb.ax !== undefined && qb.ay !== undefined && pb.ax !== undefined && pb.ay !== undefined;
          // Anders gelezen label ("kandid" vs "Naam kandidaat") begint op een andere x: dan alleen verticaal.
          let dx = useLabel ? (norm(qb.label ?? '') === norm(pb.label ?? '') ? qb.ax! - pb.ax! : 0) : qb.x - pb.x;
          const dy = useLabel ? qb.ay! - pb.ay! : qb.y - pb.y;
          if (Math.abs(dy) >= tol || Math.abs(dx) >= 2 * tol) continue;
          if (Math.abs(dx) >= tol) dx = 0;
          if (!best || Math.hypot(dx, dy) < Math.hypot(best.dx, best.dy)) best = { dx, dy };
        }
      if (!best) continue;
      for (const pb of pa) {
        // Alleen soorten die op deze pagina nog helemaal ontbreken.
        if (qa.some((b) => b.kind === pb.kind)) continue;
        const shifted = { x: pb.x + best.dx, y: pb.y + best.dy, w: pb.w, h: pb.h };
        // Bestaat er op q al een vak op die plek? Dan niets doen.
        if (q.boxes.some((b) => overlapArea(b, shifted) > 0.3 * shifted.w * shifted.h)) continue;
        const list = collected.get(pb.kind) ?? [];
        list.push({ x0: shifted.x, y0: shifted.y, x1: shifted.x + shifted.w, y1: shifted.y + shifted.h, rot: pb.rot });
        collected.set(pb.kind, list);
      }
    }
    // Horizontaal de vereniging (namen verschillen in lengte), verticaal de mediaan (één lange
    // staart of krul moet het vak niet de antwoorden in laten lopen).
    const median = (a: number[]) => {
      const b = [...a].sort((x, y) => x - y);
      return b[Math.floor((b.length - 1) / 2)];
    };
    const predictions = new Map<BoxKind, { x0: number; y0: number; x1: number; y1: number; rot: Rot; n: number }>();
    for (const [kind, list] of collected)
      predictions.set(kind, {
        x0: Math.min(...list.map((r) => r.x0)),
        x1: Math.max(...list.map((r) => r.x1)),
        y0: median(list.map((r) => r.y0)),
        y1: median(list.map((r) => r.y1)),
        rot: list[0].rot,
        n: list.length,
      });
    for (const [kind, r0] of predictions) {
      // Onrealistisch grote voorspellingen negeren
      if (r0.x1 - r0.x0 > 0.4 || r0.y1 - r0.y0 > 0.25) continue;
      // Extra marge: een afgeleid vak is minder precies.
      const mx = (r0.x1 - r0.x0) * 0.12;
      const my = (r0.y1 - r0.y0) * 0.1;
      const r = { ...r0, x0: r0.x0 - mx, x1: r0.x1 + mx, y0: r0.y0 - my, y1: r0.y1 + my };
      const box: Omit<Box, 'id'> = {
        x: Math.max(0, r.x0),
        y: Math.max(0, r.y0),
        w: Math.min(1, r.x1) - Math.max(0, r.x0),
        h: Math.min(1, r.y1) - Math.max(0, r.y0),
        kind,
        source: 'auto',
        rot: r.rot,
        text: kind === 'naam' && !q.boxes.some((b) => b.text),
        label: `afgeleid van ${r.n} andere pagina('s)`,
      };
      added.push({ page: q, box });
    }
  }
  return added;
}

/**
 * Verfijn een (afgeleid) vak met de inkt op de pagina: alle inkt die het vak raakt, wordt
 * meegenomen binnen een venster dat 25% breder is. Geeft null als er geen inkt in het vak staat. Werkt in genormaliseerde coördinaten.
 */
export function refineWithInk(mask: InkMask, W: number, H: number, b: { x: number; y: number; w: number; h: number }) {
  const r: PxRect = { x0: b.x * W, y0: b.y * H, x1: (b.x + b.w) * W, y1: (b.y + b.h) * H };
  // Staat er niets in het voorspelde vak, dan is er ook niets te verbergen.
  if (mask.count(r) < 6) return null;
  const ex = (r.x1 - r.x0) * 0.25;
  const ey = (r.y1 - r.y0) * 0.25;
  // Alleen opzij uitbreiden: boven/onder liggen vaak andere velden of de antwoorden.
  const win: PxRect = { x0: Math.max(0, r.x0 - ex), y0: r.y0, x1: Math.min(W, r.x1 + ex), y1: r.y1 };
  void ey;
  const g = mask.grow(r, win);
  const u = union(r, g)!;
  const pad = 0.01 * Math.min(W, H);
  const x0 = Math.max(0, u.x0 - (g && g.x0 < r.x0 ? pad : 0));
  const y0 = Math.max(0, u.y0 - (g && g.y0 < r.y0 ? pad : 0));
  const x1 = Math.min(W, u.x1 + (g && g.x1 > r.x1 ? pad : 0));
  const y1 = Math.min(H, u.y1 + (g && g.y1 > r.y1 ? pad : 0));
  return { x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H };
}

/** Woorden uit een bestandsnaam die als (deel van een) naam kunnen dienen. */
export function nameTokensFromFileName(fileName: string, s: Settings): string[] {
  const skip = new Set(
    [s.kwNaam, s.kwNummer, s.kwKlas, s.kwStop]
      .join(',')
      .split(/[,\s]+/)
      .map(norm)
      .concat(['scan', 'scans', 'toets', 'toetsen', 'pdf', 'kopie', 'copy', 'page', 'pagina', 'versie', 'final', 'def', 'uitwerking', 'antwoorden', 'antwoordblad', 'herkansing', 'proefwerk', 'examen', 'natuurkunde', 'wiskunde', 'scheikunde', 'biologie', 'engels', 'frans', 'duits', 'nederlands', 'geschiedenis', 'aardrijkskunde', 'economie'])
      .concat(['sjabloon', 'template', 'test', 'testje', 'voorbeeld', 'concept', 'nieuw', 'oud', 'deel', 'geanonimiseerd', 'samengevoegd', 'nagewist', 'namenweg', 'markering', 'markeringen']),
  );
  // Woorden waar een labelwoord in zit ("naamveld", "naamlijst", "klassenlijst") zijn geen naam.
  const labelParts = [s.kwNaam, s.kwNummer, s.kwKlas]
    .join(',')
    .split(/[,\s]+/)
    .map(norm)
    .filter((k) => k.length >= 4);
  return [
    ...new Set(
      fileName
        .replace(/\.[^.]+$/, '')
        .split(/[\s_\-.,()]+/)
        .map(norm)
        .filter((t) => t.length >= 4 && !/\d/.test(t) && !skip.has(t) && !labelParts.some((k) => t.includes(k))),
    ),
  ];
}

/**
 * Zoek OCR-woorden die (bijna) gelijk zijn aan een naam uit de bestandsnaam, waar ook op de
 * pagina. Geeft rechthoeken (pixels) terug met wat marge.
 */
export function findNameWords(words: OcrWord[], names: string[]): { rect: PxRect; text: string }[] {
  const out: { rect: PxRect; text: string }[] = [];
  if (!names.length) return out;
  for (const w of words) {
    const n = norm(w.text);
    if (n.length < 3 || w.conf < 45) continue;
    const hit = names.some((name) => {
      if (n === name) return true;
      // Tikfouten alleen bij langere woorden: korte namen lijken te veel op gewone woorden
      // ("Noor" ≈ "voor", "Daan" ≈ "dan").
      if (name.length < 5 || n.length < 5) return false;
      const max = name.length >= 9 ? 2 : 1;
      return Math.abs(n.length - name.length) <= max && lev(n, name, max) <= max;
    });
    if (!hit) continue;
    const h = Math.max(8, w.y1 - w.y0);
    out.push({ rect: { x0: w.x0 - 0.5 * h, y0: w.y0 - 0.6 * h, x1: w.x1 + 0.5 * h, y1: w.y1 + 0.6 * h }, text: w.text });
  }
  return out;
}

export interface SplitPage {
  boxes: { kind: BoxKind }[];
  printed?: string[];
}

export interface SplitResult {
  /** Pagina's (0-based) waar een nieuwe leerling begint, zonder 0. */
  starts: number[];
  /** Zeker genoeg om automatisch te splitsen; anders alleen voorstellen. */
  sure: boolean;
  /** ritme = vast aantal pagina's per leerling; voorblad = bij elk blad gelijk aan pagina 1. */
  method: 'ritme' | 'voorblad';
}

/** Uitkomst plus een leesbaar logboek van de afwegingen (voor het analysevenster). */
export interface SplitAnalysis {
  result: SplitResult | null;
  log: string[];
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * Herken een scan van een hele klas in één bestand en bepaal waar elke leerling begint.
 *
 * 1. Ritme: elk vast aantal pagina's per leerling (1, 2, 3, …) wordt geprobeerd, de kleinste
 *    eerst. Een ritme past als pagina 1 een naamvak heeft, bij ≥ 60% van de leerlingen het
 *    naamvak op hun eerste pagina gevonden is (een gemist naamvak wordt zo opgevangen) en de
 *    gedrukte tekst niet laat zien dat de beginpagina's verschillende bladen zijn. Naamvakken
 *    op andere pagina's (bijv. een antwoordblad met naam) mogen.
 * 2. Voorblad: hebben leerlingen niet allemaal evenveel pagina's (bijv. 4, 6 of 8), dan begint
 *    een leerling bij elke pagina die volgens de gedrukte tekst hetzelfde blad is als pagina 1.
 *
 * Alleen als de gedrukte tekst het bevestigt is de uitkomst `sure`; anders wordt splitsen
 * alleen voorgesteld.
 */
export function analyzeClassSplit(pages: SplitPage[], minParts = 3): SplitAnalysis {
  const log: string[] = [];
  const n = pages.length;
  const named = (i: number) => pages[i].boxes.some((b) => b.kind === 'naam');
  const sim0 = (i: number) => printedSimilarity(pages[0].printed, pages[i].printed);
  if (n < minParts) {
    log.push(`Maar ${n} pagina('s): te weinig voor ${minParts} of meer leerlingen.`);
    return { result: null, log };
  }
  if (!named(0)) {
    log.push('Pagina 1 heeft geen naamvak: niet als klassenscan behandeld.');
    return { result: null, log };
  }

  // 1. Vast ritme
  let fixed: SplitResult | null = null;
  for (let period = 1; n / period >= minParts; period++) {
    if (n % period) continue;
    const parts = n / period;
    const starts = Array.from({ length: parts - 1 }, (_, k) => (k + 1) * period);
    const cover = (1 + starts.filter(named).length) / parts;
    const head = `${period} p. per leerling (${parts} leerlingen):`;
    if (cover < 0.6) {
      log.push(`${head} naamvak op ${pct(cover)} van de beginpagina's → past niet.`);
      continue;
    }
    // Zijn de beginpagina's echt hetzelfde voorblad (klas), of verschillende bladen van één
    // leerling met overal de naam erop? Vergelijk de gedrukte tekst met die van pagina 1.
    let same = 0;
    let compared = 0;
    for (const st of starts) {
      const sim = sim0(st);
      if (sim === null) continue;
      compared++;
      // Hetzelfde voorblad scoort in de praktijk ~0,9–1; verschillende bladen met dezelfde kop
      // (naam, klas, titel) blijven daar ruim onder.
      if (sim >= SAME_SHEET) same++;
    }
    const cmp = compared ? `${same} van ${compared} vergeleken beginpagina's gelijk aan pagina 1` : 'gedrukte tekst niet te vergelijken';
    if (compared >= 2 && same / compared < 0.5) {
      log.push(`${head} naamvak op ${pct(cover)}, maar ${cmp} → verschillende bladen, past niet.`);
      continue;
    }
    // Staat er midden in een deel een voorblad (zelfde blad als pagina 1), dan begint daar een
    // leerling: het aantal pagina's per leerling is dan niet vast.
    const startSet = new Set(starts);
    const inside = [];
    for (let i = 1; i < n; i++) if (!startSet.has(i) && (sim0(i) ?? 0) >= SAME_SHEET) inside.push(i + 1);
    if (inside.length) {
      log.push(`${head} naamvak op ${pct(cover)}, maar voorblad midden in een deel (p. ${inside.join(', ')}) → past niet.`);
      continue;
    }
    const sure = compared >= Math.max(2, 0.6 * starts.length) && same / compared >= 0.8;
    log.push(`${head} naamvak op ${pct(cover)}, ${cmp} → past${sure ? ' (zeker)' : ' (niet zeker)'}.`);
    fixed = { starts, sure, method: 'ritme' };
    break;
  }
  const done = (result: SplitResult | null): SplitAnalysis => {
    if (!result) log.push('Conclusie: geen klassenscan herkend, niet gesplitst.');
    else
      log.push(
        `Conclusie: ${result.starts.length + 1} leerlingen via ${result.method === 'ritme' ? 'vast ritme' : 'voorblad'}; ${result.sure ? 'automatisch splitsen' : 'alleen voorstellen'}.`,
      );
    return { result, log };
  };
  if (fixed?.sure) return done(fixed);

  // 2. Wisselend aantal pagina's: elke pagina die hetzelfde blad is als pagina 1.
  let byCover: SplitResult | null = null;
  if ((pages[0].printed?.length ?? 0) < MIN_PRINTED) {
    log.push('Voorblad-methode: te weinig gedrukte tekst op pagina 1 om te vergelijken.');
  } else {
    const v = [0];
    for (let i = 1; i < n; i++) if ((sim0(i) ?? 0) >= SAME_SHEET) v.push(i);
    // Gemist voorblad herstellen: staat midden in een deel weer het 2e blad van leerling 1,
    // dan is de pagina ervoor waarschijnlijk een (slecht gelezen) voorblad.
    const repaired: number[] = [];
    if (v.length >= 2 && v[1] > 1) {
      for (let i = 2; i < n; i++) {
        if (v.includes(i) || v.includes(i - 1) || !named(i - 1)) continue;
        const prevStart = Math.max(...v.filter((st) => st < i));
        if (i - 1 - prevStart < 2) continue; // vlak na een voorblad: gewoon blad 2 van die leerling
        if ((printedSimilarity(pages[1].printed, pages[i].printed) ?? 0) >= SAME_SHEET) repaired.push(i - 1);
      }
      v.push(...repaired);
      v.sort((a, b) => a - b);
    }
    if (v.length < minParts) {
      log.push(`Voorblad-methode: maar ${v.length} pagina('s) gelijk aan pagina 1 → geen klassenscan.`);
    } else {
      const lengths = v.map((st, k) => (v[k + 1] ?? n) - st);
      const namedShare = v.filter(named).length / v.length;
      const sorted = [...lengths].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      // Veel langer dan gewoonlijk: misschien is daar een voorblad gemist (twee leerlingen in één deel).
      const long = lengths.filter((l) => l >= 1.8 * median).length;
      const head =
        `Voorblad-methode: ${v.length} beginpagina's (p. ${v.map((i) => i + 1).join(', ')}), lengtes ${lengths.join(', ')}` +
        (repaired.length ? `; voorblad op p. ${repaired.map((i) => i + 1).join(', ')} niet goed gelezen, afgeleid uit het blad erna` : '');
      if (namedShare < 0.6) {
        log.push(`${head}; maar naamvak op slechts ${pct(namedShare)} daarvan → past niet.`);
      } else {
        const sure = namedShare >= 0.8 && !long;
        log.push(
          `${head}; naamvak op ${pct(namedShare)}` +
            (long ? `; ${long} deel/delen opvallend lang (misschien een gemist voorblad)` : '') +
            ` → past${sure ? ' (zeker)' : ' (niet zeker)'}.`,
        );
        byCover = { starts: v.slice(1), sure, method: 'voorblad' };
      }
    }
  }
  return done(byCover?.sure ? byCover : (fixed ?? byCover));
}

/** Kortweg: waar beginnen de leerlingen (of null). Zie analyzeClassSplit. */
export function classSplitStarts(pages: SplitPage[], minParts = 3): SplitResult | null {
  return analyzeClassSplit(pages, minParts).result;
}

/** Vanaf deze overlap (0..1) geldt een pagina als hetzelfde blad. */
export const SAME_SHEET = 0.7;

/** Minimaal aantal gedrukte woorden om twee pagina's betrouwbaar te vergelijken. */
export const MIN_PRINTED = 6;

/**
 * Vingerafdruk van een pagina: goed leesbare woorden (OCR-zekerheid ≥ 85, ≥ 4 letters, zonder
 * cijfers). Handschrift wordt zelden zo zeker gelezen, dus dit is vooral de gedrukte tekst.
 */
export function printedWords(words: OcrWord[]): string[] {
  return [...new Set(words.filter((w) => w.conf >= 85).map((w) => norm(w.text)).filter((t) => t.length >= 4 && !/\d/.test(t)))];
}

/**
 * Overlap van twee vingerafdrukken: gedeelde woorden / grootte van de kleinste (0..1).
 * null als er te weinig tekst is om iets te zeggen.
 */
export function printedSimilarity(a?: string[], b?: string[]): number | null {
  if (!a || !b || Math.min(a.length, b.length) < MIN_PRINTED) return null;
  const set = new Set(a);
  return b.filter((w) => set.has(w)).length / Math.min(a.length, b.length);
}

/** Vak van een losse naamtreffer (bestandsnaam / namenlijst), niet bij een gedrukt label. */
export const isNameHit = (b: Pick<Box, 'label'>) => !!b.label?.startsWith('gezochte naam');

/**
 * Plekken van de goed leesbare gedrukte woorden (zie printedWords): alleen woorden die één keer
 * op de pagina staan, zodat ze bij een ander exemplaar van hetzelfde blad terug te vinden zijn.
 */
export function printedAnchors(words: OcrWord[], W: number, H: number): PrintedAnchor[] {
  const ok = words.filter((w) => w.conf >= 85).map((w) => ({ t: norm(w.text), w })).filter(({ t }) => t.length >= 4 && !/\d/.test(t));
  const count = new Map<string, number>();
  for (const { t } of ok) count.set(t, (count.get(t) ?? 0) + 1);
  return ok.filter(({ t }) => count.get(t) === 1).map(({ t, w }) => ({ t, x: (w.x0 + w.x1) / 2 / W, y: (w.y0 + w.y1) / 2 / H }));
}

/** Verschuiving van blad a naar blad b op basis van gedeelde gedrukte woorden (of null). */
export function sheetOffset(a?: PrintedAnchor[], b?: PrintedAnchor[]): { dx: number; dy: number } | null {
  if (!a?.length || !b?.length) return null;
  const pos = new Map(a.map((p) => [p.t, p]));
  const d = b.filter((q) => pos.has(q.t)).map((q) => ({ dx: q.x - pos.get(q.t)!.x, dy: q.y - pos.get(q.t)!.y }));
  if (d.length < 3) return null;
  const med = (v: number[]) => [...v].sort((x, y) => x - y)[Math.floor((v.length - 1) / 2)];
  const dx = med(d.map((v) => v.dx));
  const dy = med(d.map((v) => v.dy));
  // De meeste woorden moeten met dezelfde verschuiving kloppen (anders: ander blad of scheef).
  const fit = d.filter((v) => Math.abs(v.dx - dx) < 0.012 && Math.abs(v.dy - dy) < 0.012).length;
  return fit >= Math.max(3, 0.6 * d.length) ? { dx, dy } : null;
}

export interface SheetPage extends PeerPage {
  printed?: string[];
  printedPos?: PrintedAnchor[];
  /** Door de gebruiker gecontroleerd: niets meer aanvullen. */
  checked?: boolean;
}

/**
 * Vangnet op basis van "zelfde blad": is bij een ander exemplaar van hetzelfde gedrukte blad
 * (bijv. het voorblad van een andere leerling) een naam-, nummer- of klasvak bij een gedrukt
 * label gevonden, en ontbreekt dat vak hier (label onleesbaar door handschrift erdoorheen), dan
 * wordt het overgenomen, verschoven met de gedrukte tekst. Anders dan completeFromPeers is er
 * op deze pagina zelf geen ander vak als ankerpunt nodig. Het resultaat moet daarna nog op de
 * inkt bijgesneden worden (refineWithInk): een leeg vak wordt niet toegevoegd.
 */
export function completeFromSameSheet(pages: SheetPage[]): { page: SheetPage; box: Omit<Box, 'id'> }[] {
  const added: { page: SheetPage; box: Omit<Box, 'id'> }[] = [];
  const sameShape = (a: PeerPage, b: PeerPage) => Math.abs(a.wPt / a.hPt - b.wPt / b.hPt) < 0.02;
  /** Vakken die echt bij een gelezen label horen (niet afgeleid, geen losse naamtreffer). */
  const fromLabel = (p: SheetPage) => p.boxes.filter((b) => b.source === 'auto' && b.ax !== undefined && b.kind !== 'handmatig' && !isNameHit(b));
  for (const q of pages) {
    if (q.checked) continue;
    const collected = new Map<BoxKind, { x0: number; y0: number; x1: number; y1: number; rot: Rot }[]>();
    for (const p of pages) {
      if (p === q || !sameShape(p, q)) continue;
      const src = fromLabel(p);
      if (!src.length) continue;
      if ((printedSimilarity(p.printed, q.printed) ?? 0) < SAME_SHEET) continue;
      const off = sheetOffset(p.printedPos, q.printedPos);
      if (!off) continue;
      for (const b of src) {
        // Alleen soorten die hier nog niet bij een label gevonden zijn.
        if (q.boxes.some((x) => x.kind === b.kind && !isNameHit(x))) continue;
        const r = { x: b.x + off.dx, y: b.y + off.dy, w: b.w, h: b.h };
        if (q.boxes.some((x) => !isNameHit(x) && overlapArea(x, r) > 0.3 * r.w * r.h)) continue;
        const list = collected.get(b.kind) ?? [];
        list.push({ x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h, rot: b.rot });
        collected.set(b.kind, list);
      }
    }
    const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
    for (const [kind, list] of collected) {
      // Horizontaal de vereniging (namen verschillen in lengte), verticaal de mediaan.
      const r = { x0: Math.min(...list.map((v) => v.x0)), x1: Math.max(...list.map((v) => v.x1)), y0: median(list.map((v) => v.y0)), y1: median(list.map((v) => v.y1)) };
      if (r.x1 - r.x0 > 0.45 || r.y1 - r.y0 > 0.25) continue;
      const mx = (r.x1 - r.x0) * 0.08;
      const my = (r.y1 - r.y0) * 0.15;
      const x0 = Math.max(0, r.x0 - mx);
      const y0 = Math.max(0, r.y0 - my);
      added.push({
        page: q,
        box: {
          x: x0,
          y: y0,
          w: Math.min(1, r.x1 + mx) - x0,
          h: Math.min(1, r.y1 + my) - y0,
          kind,
          source: 'auto',
          rot: list[0].rot,
          text: kind === 'naam' && !q.boxes.some((b) => b.text),
          label: `zelfde blad als ${list.length} andere pagina('s)`,
        },
      });
    }
  }
  return added;
}

// ───────────────────────── Kopwoord (logo) ─────────────────────────

/** Kopwoorden uit de instellingen (genormaliseerd). */
export const kopWords = (s: Settings) => s.kwKop.split(/[,;\n]+/).map(norm).filter((t) => t.length >= 4);

/**
 * Het kopwoord op de pagina (bijv. "COORNHERT" in het logo), als genormaliseerde rechthoek, of
 * undefined. Een tikfout mag bij woorden vanaf 6 letters.
 */
export function findKop(words: OcrWord[], kop: string[], W: number, H: number) {
  if (!kop.length) return undefined;
  const hit = words
    .filter((w) => w.conf >= 60)
    .find((w) => {
      const n = norm(w.text);
      return kop.some((k) => n === k || (k.length >= 6 && Math.abs(n.length - k.length) <= 1 && lev(n, k, 1) <= 1));
    });
  return hit ? { x: hit.x0 / W, y: hit.y0 / H, w: (hit.x1 - hit.x0) / W, h: (hit.y1 - hit.y0) / H } : undefined;
}

export interface KopPage extends SheetPage {
  kop?: { x: number; y: number; w: number; h: number };
}

/**
 * Standaardplek van het invulblok (Naam/Vak/Datum/Klas) ten opzichte van het kopwoord, in
 * breedtes van het kopwoord, vanaf de linkerkant ervan: rechts ernaast, iets hoger tot iets
 * lager. Gemeten op het antwoordblad met het Coornhert-logo; wordt alleen gebruikt als er in de
 * hele stapel geen enkel voorbeeld is om van te leren.
 */
const KOP_BLOK = { x0: 1.4, x1: 3.45, y0: -0.2, y1: 0.55 };

/**
 * Vangnet op basis van het kopwoord: staat het kopwoord op de pagina maar is er geen naam- (of
 * klas-/nummer)vak bij een label gevonden, dan komt er een vak op de plek waar dat bij andere
 * pagina's met hetzelfde kopwoord wél gevonden is (in verhouding tot de plek en grootte van het
 * kopwoord). Zonder enig voorbeeld: alleen een naamvak op de standaardplek naast het kopwoord.
 * Daarna nog bijsnijden op de inkt (refineWithInk); een leeg vak wordt niet toegevoegd.
 */
export function completeFromHeader(pages: KopPage[]): { page: KopPage; box: Omit<Box, 'id'> }[] {
  const added: { page: KopPage; box: Omit<Box, 'id'> }[] = [];
  const pt = (p: KopPage, r: { x: number; y: number; w: number; h: number }) => ({ x: r.x * p.wPt, y: r.y * p.hPt, w: r.w * p.wPt, h: r.h * p.hPt });
  const fromLabel = (p: KopPage) => p.boxes.filter((b) => b.source === 'auto' && b.ax !== undefined && b.kind !== 'handmatig' && !isNameHit(b));
  // Voorbeelden: vak bij een label, vlak bij het kopwoord; plek in kopwoord-breedtes.
  const examples = new Map<BoxKind, { x0: number; y0: number; x1: number; y1: number; rot: Rot }[]>();
  for (const p of pages) {
    if (!p.kop) continue;
    const k = pt(p, p.kop);
    if (k.w <= 0) continue;
    for (const b of fromLabel(p)) {
      const r = pt(p, b);
      const rel = { x0: (r.x - k.x) / k.w, y0: (r.y - k.y) / k.w, x1: (r.x + r.w - k.x) / k.w, y1: (r.y + r.h - k.y) / k.w, rot: b.rot };
      if (rel.x0 < -1 || rel.x1 > 6 || rel.y0 < -1.5 || rel.y1 > 2) continue;
      const list = examples.get(b.kind) ?? [];
      list.push(rel);
      examples.set(b.kind, list);
    }
  }
  const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
  for (const q of pages) {
    if (!q.kop || q.checked) continue;
    const k = pt(q, q.kop);
    const kinds = new Set<BoxKind>([...examples.keys(), 'naam']);
    for (const kind of kinds) {
      if (q.boxes.some((b) => b.kind === kind && !isNameHit(b))) continue;
      const list = examples.get(kind);
      // Standaardplek alleen bij een kopwoord bovenaan de pagina (logo), niet ergens in de tekst.
      if (!list && (kind !== 'naam' || q.kop.y > 0.25)) continue;
      const rel = list
        ? { x0: Math.min(...list.map((v) => v.x0)), x1: Math.max(...list.map((v) => v.x1)), y0: median(list.map((v) => v.y0)), y1: median(list.map((v) => v.y1)), rot: list[0].rot }
        : { ...KOP_BLOK, rot: 0 as Rot };
      const x0 = Math.max(0, (k.x + rel.x0 * k.w) / q.wPt);
      const y0 = Math.max(0, (k.y + rel.y0 * k.w) / q.hPt);
      const x1 = Math.min(1, (k.x + rel.x1 * k.w) / q.wPt);
      const y1 = Math.min(1, (k.y + rel.y1 * k.w) / q.hPt);
      if (x1 <= x0 || y1 <= y0) continue;
      const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      if (q.boxes.some((b) => !isNameHit(b) && overlapArea(b, box) > 0.3 * box.w * box.h)) continue;
      added.push({
        page: q,
        box: {
          ...box,
          kind,
          source: 'auto',
          rot: rel.rot,
          text: kind === 'naam' && !q.boxes.some((b) => b.text),
          label: list ? `naast kopwoord (geleerd van ${list.length} pagina('s))` : 'naast kopwoord (standaardplek)',
        },
      });
    }
  }
  return added;
}

// ───────────────────────── Geprinte markeringen ─────────────────────────

export interface MarkerSquare {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Zijde in pixels. */
  s: number;
}

/** Zijde van een markering in mm (zie public/naamveld-sjabloon.docx), en wat nog meetelt. */
export const MARKER_MM = 5;
const MARKER_MIN_MM = 3;
const MARKER_MAX_MM = 8.5;

/**
 * Dichte zwarte vierkantjes (ca. 5 mm, wit eromheen) op de pagina: de geprinte markeringen
 * linksboven en rechtsonder een naamveld. Geen OCR: alleen de vorm. Handschrift, opsommings-
 * tekens, foto's en balken in een logo vallen af op maat, vierkantheid, vulling of de witte rand.
 */
export function findMarkerSquares(img: { data: Uint8ClampedArray | Uint8Array; width: number; height: number }, dpi: number): MarkerSquare[] {
  const f = Math.max(1, Math.floor(dpi / 100));
  const W = Math.floor(img.width / f);
  const H = Math.floor(img.height / f);
  const dark = new Uint8Array(W * H);
  const d = img.data;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let sum = 0;
      for (let j = 0; j < f; j++)
        for (let i = 0; i < f; i++) {
          const k = ((y * f + j) * img.width + x * f + i) * 4;
          sum += 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
        }
      if (sum / (f * f) < 110) dark[y * W + x] = 1;
    }
  const pxPerMm = dpi / f / 25.4;
  const minS = MARKER_MIN_MM * pxPerMm;
  const maxS = MARKER_MAX_MM * pxPerMm;
  const out: MarkerSquare[] = [];
  const seen = new Uint8Array(W * H);
  const stack: number[] = [];
  for (let start = 0; start < W * H; start++) {
    if (!dark[start] || seen[start]) continue;
    let x0 = W;
    let y0 = H;
    let x1 = 0;
    let y1 = 0;
    let n = 0;
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const k = stack.pop()!;
      const x = k % W;
      const y = (k - x) / W;
      n++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (const nb of [x > 0 ? k - 1 : -1, x < W - 1 ? k + 1 : -1, y > 0 ? k - W : -1, y < H - 1 ? k + W : -1])
        if (nb >= 0 && dark[nb] && !seen[nb]) {
          seen[nb] = 1;
          stack.push(nb);
        }
    }
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    if (w < minS || h < minS || w > maxS || h > maxS) continue;
    if (w / h < 0.75 || w / h > 1.33 || n < 0.82 * w * h) continue;
    // Wit eromheen: anders is het deel van iets groters (foto, tabel, logo).
    const m = Math.max(2, Math.round(0.4 * Math.max(w, h)));
    let ring = 0;
    let ringDark = 0;
    for (let y = y0 - m; y <= y1 + m; y++)
      for (let x = x0 - m; x <= x1 + m; x++) {
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) continue;
        ring++;
        if (x >= 0 && y >= 0 && x < W && y < H && dark[y * W + x]) ringDark++;
      }
    if (ringDark > 0.08 * ring) continue;
    out.push({ x0: x0 * f, y0: y0 * f, x1: (x1 + 1) * f, y1: (y1 + 1) * f, s: ((w + h) / 2) * f });
  }
  return out;
}

/**
 * Naamvelden uit paren markeringen: twee even grote vierkantjes op diagonale hoeken
 * (linksboven + rechtsonder). Het veld is de rechthoek die ze samen omsluiten. Bij een 90°
 * gedraaide scan liggen ze op de andere diagonaal (staande velden); de richting met de meeste
 * velden wordt gebruikt.
 */
export function markerFields(squares: MarkerSquare[]): { rect: PxRect; vertical: boolean }[] {
  const c = (q: MarkerSquare) => ({ x: (q.x0 + q.x1) / 2, y: (q.y0 + q.y1) / 2 });
  const pairsFor = (anti: boolean) => {
    const cand: { a: number; b: number; d: number }[] = [];
    squares.forEach((A, a) =>
      squares.forEach((B, b) => {
        if (a === b) return;
        const ratio = A.s / B.s;
        if (ratio < 0.7 || ratio > 1.43) return;
        const s = (A.s + B.s) / 2;
        const dx = c(B).x - c(A).x;
        const dy = c(B).y - c(A).y;
        // A is de bovenste; gewone diagonaal: B rechtsonder, andere diagonaal: B linksonder.
        if (dy < 1.5 * s || dy > 60 * s || Math.abs(dx) < 1.5 * s || Math.abs(dx) > 60 * s) return;
        if (anti ? dx > 0 : dx < 0) return;
        // Een naamveld is liggend (breder dan hoog); bij een 90° gedraaide scan staand. Zo
        // worden twee rechtsonder-hoeken van velden onder elkaar niet aan elkaar gekoppeld.
        if (anti ? Math.abs(dx) > dy : Math.abs(dx) < dy) return;
        cand.push({ a, b, d: Math.hypot(dx, dy) });
      }),
    );
    cand.sort((p, q) => p.d - q.d);
    const used = new Set<number>();
    const out: { rect: PxRect; vertical: boolean }[] = [];
    for (const p of cand) {
      if (used.has(p.a) || used.has(p.b)) continue;
      used.add(p.a);
      used.add(p.b);
      const A = squares[p.a];
      const B = squares[p.b];
      const rect = { x0: Math.min(A.x0, B.x0), y0: Math.min(A.y0, B.y0), x1: Math.max(A.x1, B.x1), y1: Math.max(A.y1, B.y1) };
      out.push({ rect, vertical: rect.y1 - rect.y0 > rect.x1 - rect.x0 });
    }
    return out;
  };
  // De richting met de meeste velden wint (bij een gedraaide scan kan een "verkeerd" paar
  // over twee velden heen toevallig liggend zijn).
  const main = pairsFor(false);
  const anti = pairsFor(true);
  return anti.length > main.length ? anti : main;
}

/** Zoveel mm minder hoog dan eerst gemeten (kopstrook bij het logo en invulblok met meerdere
 * regels): er is ook papier met een kleinere kop, waar de strook anders over de eerste regel van
 * de leerling viel. */
export const KOP_MINDER_MM = 8;

/**
 * Kopstrook: staat het kopwoord (logo) bovenaan, dan gaat de hele bovenkant weg: van de
 * bovenrand tot iets onder het invulblok naast het logo (0,65 × de breedte van het kopwoord
 * onder de bovenkant ervan, min KOP_MINDER_MM, of verder als daar nog een gevonden vak doorloopt). Over de volle
 * breedte; bij een liggende pagina (twee A4's naast elkaar) alleen de helft met het logo.
 * Alles in pixels van de pagina. undefined als het kopwoord niet bovenaan staat.
 */
export function kopStrip(
  kop: { x: number; y: number; w: number; h: number },
  W: number,
  H: number,
  boxes: { x: number; y: number; w: number; h: number; kind: BoxKind }[] = [],
  /** Pixels per mm; standaard: de hoogte is 297 mm (A4 staand, of twee A4's naast elkaar). */
  pxPerMm = H / 297,
): PxRect | undefined {
  if (kop.y > 0.25) return undefined;
  const kw = kop.w * W;
  let y1 = Math.max(kop.y * H + kop.h * H, kop.y * H + 0.65 * kw - KOP_MINDER_MM * pxPerMm);
  const landscape = W > H;
  const right = kop.x + kop.w / 2 > 0.5;
  const x0 = landscape && right ? W / 2 : 0;
  const x1 = landscape && !right ? W / 2 : W;
  // Vakken (naam/nummer/klas) die in de strook beginnen, horen bij het invulblok: meenemen.
  for (const b of boxes) {
    if (b.kind === 'handmatig') continue;
    const top = b.y * H;
    const bottom = (b.y + b.h) * H;
    const cx = (b.x + b.w / 2) * W;
    if (top < y1 && bottom > y1 && bottom < 0.3 * H && cx >= x0 && cx <= x1) y1 = bottom;
  }
  y1 = Math.min(H, y1 + 0.005 * H);
  return { x0, y0: 0, x1, y1 };
}

const KOPBLOK_NAAM = new Set(['naam', 'kandidaat', 'naamkandidaat']);
const KOPBLOK_ANDER = new Set(['vak', 'datum', 'klas', 'cijfer', 'examen', 'examenno', 'examennr', 'examenvak', 'leerlingnummer', 'kandidaatnummer']);

/**
 * Invulblok van het antwoordblad of kladpapier herkennen aan de labels zelf (voor als het logo
 * niet gelezen wordt): in de bovenkant minstens een naamlabel en nog een ander label (Vak,
 * Datum, Klas, Cijfer, Examen no.). Geeft de strook van de bovenrand tot drie regelhoogtes onder
 * het laagste label, over de volle breedte (bij een liggende pagina de helft met de labels).
 * `words` in pixels van de hele pagina; alleen woorden in de bovenste 25% tellen.
 */
export function headerBlockStrip(words: OcrWord[], W: number, H: number, pxPerMm = H / 297): PxRect | undefined {
  // Een label in een invulblok eindigt op ":" (of "."), eventueel na een tweede woord ("Naam
  // kandidaat:", "Examen no.:"). Zo tellen "naam" en "klas" in een zin ("Vul je naam en klas
  // hierboven in") niet mee.
  const isLabel = (w: OcrWord) => {
    if (/[:.]\s*$/.test(w.text)) return true;
    const h = w.y1 - w.y0;
    return words.some((o) => o !== w && o.line === w.line && o.x0 >= w.x1 && Math.abs(o.y0 - w.y0) < h && o.x0 - w.x1 < 1.5 * h && /[:.]\s*$/.test(o.text));
  };
  const hits = words.filter((w) => w.conf >= 60 && w.y1 < 0.25 * H && isLabel(w)).map((w) => ({ w, t: norm(w.text) }));
  const naam = hits.filter((h) => KOPBLOK_NAAM.has(h.t)).sort((a, b) => a.w.y0 - b.w.y0)[0];
  if (!naam) return undefined;
  // Regelhoogte van gedrukte labels; handschrift dat met het label versmolten is, telt niet mee.
  const lineH = Math.min(naam.w.y1 - naam.w.y0, 0.012 * H);
  // Alleen labels die bij hetzelfde blok horen: vlak bij het naamlabel (niet bijv. "cijfer" in
  // een formulekader verderop).
  const ander = hits.filter(
    (h) =>
      KOPBLOK_ANDER.has(h.t) &&
      h.w.y0 > naam.w.y0 - 2 * lineH &&
      h.w.y0 < naam.w.y1 + 7 * lineH &&
      Math.abs((h.w.x0 + h.w.x1) / 2 - (naam.w.x0 + naam.w.x1) / 2) < 0.6 * W,
  );
  if (!ander.length) return undefined;
  const block = [naam.w, ...ander.map((h) => h.w)];
  const lowest = Math.max(...block.map((w) => w.y1));
  let y1 = lowest + 3 * lineH;
  // Invulblok met meerdere regels (Vak/Datum/Cijfer/Examen): alle regels meenemen, ook als de OCR
  // de onderste labels mist (ongeveer drie regels plus het handschrift eronder), min KOP_MINDER_MM;
  // maar altijd minstens een regel onder het laagste gelezen label.
  if (ander.some((h) => h.t !== 'klas')) y1 = Math.max(lowest + lineH, Math.max(y1, naam.w.y0 + 9 * lineH) - KOP_MINDER_MM * pxPerMm);
  const cx = block.reduce((a, w) => a + (w.x0 + w.x1) / 2, 0) / block.length;
  const landscape = W > H;
  return { x0: landscape && cx > W / 2 ? W / 2 : 0, y0: 0, x1: landscape && cx <= W / 2 ? W / 2 : W, y1: Math.min(H, y1) };
}

// ───────────────────────── Slank naamkader ─────────────────────────

/**
 * Slanke rechthoekige kaders (dunne zwarte rand, minstens 4× zo breed als hoog, 4–25 mm hoog,
 * minstens 50 mm breed), zoals het "NAAM: …… Klas ……"-kader bovenaan een voorblad. Alleen de
 * vorm: twee lange evenwijdige lijnen boven elkaar die even breed zijn, met aan beide kanten
 * een korte verticale lijn. Handschrift dat door de rand loopt, stoort niet.
 * `img` is (een deel van) de pagina; coördinaten in pixels daarvan.
 */
export function findSlimBoxes(img: { data: Uint8ClampedArray | Uint8Array; width: number; height: number }, dpi: number): PxRect[] {
  const f = Math.max(1, Math.floor(dpi / 100));
  const W = Math.floor(img.width / f);
  const H = Math.floor(img.height / f);
  const mm = dpi / f / 25.4;
  const dark = new Uint8Array(W * H);
  const d = img.data;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let lo = 255;
      for (let j = 0; j < f; j++)
        for (let i = 0; i < f; i++) {
          const k = ((y * f + j) * img.width + x * f + i) * 4;
          lo = Math.min(lo, 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2]);
        }
      if (lo < 150) dark[y * W + x] = 1;
    }
  // 1. Lange horizontale lijnen (kleine onderbrekingen mogen).
  const gap = Math.max(2, Math.round(1 * mm));
  const minLen = 50 * mm;
  type Seg = { y: number; x0: number; x1: number };
  const rowsSegs: Seg[] = [];
  for (let y = 0; y < H; y++) {
    let start = -1;
    let last = -1;
    for (let x = 0; x <= W; x++) {
      const on = x < W && dark[y * W + x];
      if (on) {
        if (start < 0) start = x;
        last = x;
      } else if (start >= 0 && x - last > gap) {
        if (last - start >= minLen) rowsSegs.push({ y, x0: start, x1: last });
        start = -1;
      }
    }
  }
  // Rijen van dezelfde (dikke) lijn samenvoegen.
  const lines: Seg[] = [];
  for (const s of rowsSegs) {
    const l = lines.find((o) => s.y - o.y <= 3 && Math.abs(o.x0 - s.x0) < 3 * mm && Math.abs(o.x1 - s.x1) < 3 * mm);
    if (l) l.y = s.y;
    else lines.push({ ...s });
  }
  // 2. Paren lijnen met korte zijkanten.
  const vertical = (x: number, y0: number, y1: number) => {
    let best = 0;
    for (let dx = -2; dx <= 2; dx++) {
      const xx = x + dx;
      if (xx < 0 || xx >= W) continue;
      let n = 0;
      for (let y = y0; y <= y1; y++) if (dark[y * W + xx]) n++;
      best = Math.max(best, n / (y1 - y0 + 1));
    }
    return best;
  };
  const out: PxRect[] = [];
  for (const a of lines)
    for (const b of lines) {
      const h = b.y - a.y;
      if (h < 4 * mm || h > 25 * mm) continue;
      if (Math.abs(a.x0 - b.x0) > 3 * mm || Math.abs(a.x1 - b.x1) > 3 * mm) continue;
      const x0 = Math.min(a.x0, b.x0);
      const x1 = Math.max(a.x1, b.x1);
      if ((x1 - x0) / h < 4) continue;
      if (vertical(x0, a.y, b.y) < 0.6 || vertical(x1, a.y, b.y) < 0.6) continue;
      const r = { x0: x0 * f, y0: a.y * f, x1: (x1 + 1) * f, y1: (b.y + 1) * f };
      if (!out.some((o) => Math.abs(o.x0 - r.x0) < 3 * mm * f && Math.abs(o.y0 - r.y0) < 3 * mm * f)) out.push(r);
    }
  return out;
}

/** Staat er in (of tegen) het kader een woord dat op "Naam" of "Klas" lijkt? */
export function slimBoxHasLabel(box: PxRect, words: OcrWord[], pad: number) {
  return words.some((w) => {
    if (w.conf < 40) return false;
    const t = norm(w.text);
    if (!(t.startsWith('naa') || t.startsWith('nam') || t.startsWith('kla') || t.includes('naam') || t.includes('klas'))) return false;
    return w.x1 > box.x0 - pad && w.x0 < box.x1 + pad && w.y1 > box.y0 - pad && w.y0 < box.y1 + pad;
  });
}

/**
 * Naamkader leren van de rest van de stapel: is op een pagina een slank kader gevonden zonder
 * leesbaar "Naam"/"Klas", maar staat op een andere pagina een bevestigd naamkader van dezelfde
 * maat op (ongeveer) dezelfde plek, dan telt het hier ook. Geeft de bovenstrook (van de bovenrand
 * tot 4 mm onder het kader; bij twee A4's naast elkaar alleen die helft).
 */
export function completeFromFrames(pages: (PeerPage & { frames?: SlimFrame[]; checked?: boolean })[]): { page: PeerPage; box: Omit<Box, 'id'> }[] {
  const added: { page: PeerPage; box: Omit<Box, 'id'> }[] = [];
  const sameShape = (a: PeerPage, b: PeerPage) => Math.abs(a.wPt / a.hPt - b.wPt / b.hPt) < 0.02;
  const confirmed = pages.flatMap((p) => (p.frames ?? []).filter((f) => f.ok).map((f) => ({ p, f })));
  if (!confirmed.length) return added;
  for (const q of pages) {
    if (q.checked) continue;
    for (const f of q.frames ?? []) {
      if (f.ok) continue;
      const src = confirmed.find(
        (c) => c.p !== q && sameShape(c.p, q) && Math.abs(c.f.w - f.w) < 0.03 && Math.abs(c.f.h - f.h) < 0.012 && Math.abs(c.f.x - f.x) < 0.04 && Math.abs(c.f.y - f.y) < 0.04,
      );
      if (!src) continue;
      const y1 = Math.min(1, f.y + f.h + 4 / ((q.hPt / 72) * 25.4));
      // Al weggehaald door een andere bovenstrook?
      if (q.boxes.some((b) => b.y <= 0.001 && b.y + b.h >= y1 - 0.002 && b.x <= f.x && b.x + b.w >= f.x + f.w)) continue;
      const land = q.wPt > q.hPt;
      const cx = f.x + f.w / 2;
      const x0 = land && cx > 0.5 ? 0.5 : 0;
      const x1 = land && cx <= 0.5 ? 0.5 : 1;
      added.push({
        page: q,
        box: { x: x0, y: 0, w: x1 - x0, h: y1, kind: 'naam', source: 'auto', rot: 0, text: !q.boxes.some((b) => b.text), label: 'kopstrook (naamkader, geleerd van de stapel)' },
      });
      break;
    }
  }
  return added;
}

/** Woord dat op "Naam" of "Klas" lijkt; `ruim`: ook met één OCR-fout ("NAAN", "KIas"). */
export function looksLikeLabel(text: string, ruim: boolean) {
  const t = norm(text);
  if (t.startsWith('naa') || t.startsWith('nam') || t.startsWith('kla') || t.includes('naam') || t.includes('klas')) return true;
  if (!ruim || t.length < 3 || t.length > 6) return false;
  const near = (a: string, b: string) => {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
  };
  return ['naam', 'klas', 'name'].some((k) => near(t, k) || near(t.slice(0, 4), k));
}

