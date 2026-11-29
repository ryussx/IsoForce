// Set recording and ARX-style metrics.
import type { ForceSample } from "./scale";

export type Contraction = "complete" | "concentric" | "eccentric";
export const SIDE_LABEL: Record<string, string> = { both: "", left: "Left", right: "Right", altLR: "Alt L→R", altRL: "Alt R→L" };
export const CONTRACTION_LABEL: Record<string, string> = { complete: "", concentric: "Concentric", eccentric: "Eccentric" };
/** Display name with how it was performed, e.g. "SR Chest Press — Right, Eccentric". */
export function displayName(exercise: string, side: string, contraction?: string, handle?: string, links?: number, extKg?: number) {
  const parts = [handle?.trim() ?? "", SIDE_LABEL[side] ?? "", CONTRACTION_LABEL[contraction ?? "complete"] ?? "", (links ?? 0) > 1 ? `${links} links` : "", extKg ? `+${extKg} kg` : ""].filter(Boolean);
  return parts.length ? `${exercise} — ${parts.join(", ")}` : exercise;
}
/** Key for maxes / comparisons. Complete contraction keeps the legacy "exercise|side" key. */
export function variantKey(exercise: string, side: string, contraction?: string, handle?: string, links?: number, extKg?: number) {
  const c = contraction ?? "complete", h = handle?.trim() ?? "", l = (links ?? 0) > 1 ? links! : 0, e = extKg ?? 0;
  let k = c === "complete" && !h && !l && !e ? `${exercise}|${side}` : `${exercise}|${side}|${c}`;
  if (h || l || e) k += `|${h}`;
  if (l || e) k += `|${l}L`;
  if (e) k += `|${e}E`;
  return k;
}
export function sameVariant(s: SetRecord, exercise: string, side: string, contraction?: string, handle?: string, links?: number, extKg?: number) {
  return s.exercise === exercise && s.side === side && (s.contraction ?? "complete") === (contraction ?? "complete") && (s.handle ?? "") === (handle?.trim() ?? "") && Math.max(1, s.links ?? 1) === Math.max(1, links ?? 1) && (s.extKg ?? 0) === (extKg ?? 0);
}

export interface SetRecord {
  id: string;
  exercise: string;
  side: "both" | "left" | "right" | "altLR" | "altRL";
  contraction?: Contraction; // undefined = complete
  handle?: string; // bar, rings, straps… (empty = unspecified)
  sides?: SidesStats; // per-side metrics for alternating sets
  links?: number; // connectors (carabiners, hooks, shackles) in the rig; 0 = unspecified
  extKg?: number; // external load worn/held (vest, belt), separate from scale force
  offsetKg?: number; // subtracted from every reading (e.g. body weight when hanging)
  low?: number; // lowest (most negative) reading in the set, only meaningful with an offset
  mode: string; // free | hold | ramp | reps | maxtest | critical
  startedAt: number;
  durationS: number;
  samples: { t: number; kg: number }[]; // t = seconds from start
  peak: number;
  avg: number; // "intensity"
  output: number; // kg·s, force integrated over time
  inroad: number; // % drop from early peak to late peak
  reps?: RepInfo[]; // auto-detected, informational only
  manualReps?: number; // user-entered; undefined/blank means 1
  performedAt?: number; // ms epoch of the day the set counts for; defaults to startedAt
  note?: string;
}

/** Reps to record for logging: the user's number, else 1. Never the auto count. */
export function repsFor(s: SetRecord): number { return s.manualReps && s.manualReps > 0 ? Math.round(s.manualReps) : 1; }
/** Day the set counts for. */
export function performedAt(s: SetRecord): number { return s.performedAt ?? s.startedAt; }

export interface RepInfo {
  index: number;
  peak: number;   // always positive (|force|)
  peakT?: number; // seconds, when the peak happened
  startS: number;
  endS: number;
  durationS: number;
  output?: number; // kg·s within the rep (|force|)
  sign?: 1 | -1;   // -1 = a dip below zero (offset mode: the other arm was working)
  side?: "left" | "right"; // set for alternating sides
}
export interface SideStats { reps: number; peak: number; avg: number; output: number }
export type SidesStats = { left?: SideStats; right?: SideStats };

/** Tag reps with a side for alternating sets. With dips (sign -1) present, the sign decides the side;
 *  otherwise reps alternate odd/even starting with the first side. */
export function assignSides(reps: RepInfo[], side: string): RepInfo[] {
  if (side !== "altLR" && side !== "altRL") return reps;
  const first: "left" | "right" = side === "altLR" ? "left" : "right", second = first === "left" ? "right" : "left";
  const bipolar = reps.some((r) => r.sign === -1);
  if (bipolar) {
    const firstSign = reps[0]?.sign ?? 1;
    return reps.map((r) => ({ ...r, side: (r.sign ?? 1) === firstSign ? first : second }));
  }
  return reps.map((r, i) => ({ ...r, side: i % 2 === 0 ? first : second }));
}
export function sideStats(reps: RepInfo[]): SidesStats {
  const out: SidesStats = {};
  for (const sd of ["left", "right"] as const) {
    const rs = reps.filter((r) => r.side === sd);
    if (!rs.length) continue;
    const output = rs.reduce((a, r) => a + (r.output ?? 0), 0), dur = rs.reduce((a, r) => a + r.durationS, 0);
    out[sd] = { reps: rs.length, peak: r2(Math.max(...rs.map((r) => r.peak))), avg: r2(dur > 0 ? output / dur : 0), output: r2(output) };
  }
  return out;
}

const ACTIVE_KG = 2; // below this we consider the athlete "resting"

export class SetRecorder {
  private samples: { t: number; kg: number }[] = [];
  private t0 = 0;
  recording = false;

  start() {
    this.samples = [];
    this.t0 = Date.now();
    this.recording = true;
  }

  push(s: ForceSample) {
    if (!this.recording) return;
    this.samples.push({ t: (s.t - this.t0) / 1000, kg: s.kg });
  }

  peakSoFar(): number { let m = 0; for (const p of this.samples) if (p.kg > m) m = p.kg; return m; }

  elapsed(): number {
    return this.recording ? (Date.now() - this.t0) / 1000 : 0;
  }

  current(): { t: number; kg: number }[] {
    return this.samples;
  }

  finish(meta: { exercise: string; side: SetRecord["side"]; mode: string; contraction?: Contraction; handle?: string; links?: number; extKg?: number; offsetKg?: number }): SetRecord | null {
    this.recording = false;
    const s = this.samples;
    if (s.length < 3) return null;
    const m = computeMetrics(s);
    return {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      exercise: meta.exercise,
      side: meta.side,
      contraction: meta.contraction ?? "complete",
      handle: meta.handle?.trim() || undefined,
      links: meta.links || undefined,
      extKg: meta.extKg || undefined,
      offsetKg: meta.offsetKg || undefined,
      mode: meta.mode,
      startedAt: this.t0,
      durationS: s[s.length - 1].t,
      samples: s,
      ...m,
      sides: (meta.side === "altLR" || meta.side === "altRL") ? sideStats(assignSides(detectReps(s, undefined, { bipolar: !!meta.offsetKg }), meta.side)) : undefined,
      reps: assignSides(detectReps(s, undefined, { bipolar: !!meta.offsetKg && (meta.side === "altLR" || meta.side === "altRL") }), meta.side),
    };
  }
}

export function computeMetrics(s: { t: number; kg: number }[]) {
  let peak = 0, sum = 0, output = 0, low = 0;
  for (let i = 0; i < s.length; i++) {
    low = Math.min(low, s[i].kg); // most negative reading (offset mode: how much the other arm carried)
    const kg = Math.max(0, s[i].kg);
    peak = Math.max(peak, kg);
    sum += kg;
    if (i > 0) output += kg * (s[i].t - s[i - 1].t);
  }
  const avg = sum / s.length;
  // inroad: compare best force in the first active 20% vs the last active 20%
  const active = s.filter((p) => p.kg > ACTIVE_KG);
  let inroad = 0;
  if (active.length >= 10) {
    const n = Math.max(3, Math.floor(active.length * 0.2));
    const early = Math.max(...active.slice(0, n).map((p) => p.kg));
    const late = Math.max(...active.slice(-n).map((p) => p.kg));
    inroad = early > 0 ? Math.max(0, ((early - late) / early) * 100) : 0;
  }
  return { peak: r2(peak), avg: r2(avg), output: r2(output), inroad: r2(inroad), low: r2(low) };
}

/** Split a set into reps by finding stretches where force rises above a threshold. */
/** User-tunable rep detection. refKg = the force the percentages refer to (undefined = this set's peak). */
export interface RepRules { startPct?: number; endPct?: number; minS?: number; refKg?: number }
export let repRules: RepRules = {};
export function setRepRules(r: RepRules) { repRules = r; }

export function detectReps(s: { t: number; kg: number }[], rules: RepRules = repRules, opts: { bipolar?: boolean } = {}): RepInfo[] {
  if (s.length < 5) return [];
  if (opts.bipolar) {
    // positive humps + dips below zero (mirrored), merged in time order
    const pos = detectOne(s, rules, 1), neg = detectOne(s.map((p) => ({ t: p.t, kg: -p.kg })), rules, -1);
    const all = [...pos, ...neg].sort((a, b) => a.startS - b.startS).map((r, i) => ({ ...r, index: i + 1 }));
    return all.length >= 2 ? all : [];
  }
  const reps = detectOne(s, rules, 1);
  // A single long hold is not "reps"
  return reps.length >= 2 ? reps : [];
}

function detectOne(s: { t: number; kg: number }[], rules: RepRules, sign: 1 | -1): RepInfo[] {
  const peakAll = Math.max(...s.map((p) => p.kg));
  if (peakAll < ACTIVE_KG * 2) return [];
  const ref = rules.refKg && rules.refKg > 0 ? rules.refKg : peakAll;
  const startPct = (rules.startPct ?? 35) / 100, endPct = Math.min((rules.endPct ?? 20) / 100, startPct * 0.95);
  const minS = rules.minS ?? 0.6;
  const on = Math.max(ACTIVE_KG, ref * startPct);
  const off = Math.max(ACTIVE_KG * 0.5, ref * endPct);
  const reps: RepInfo[] = [];
  let inRep = false, start = 0, peak = 0, peakT = 0, out = 0, prevT = 0;
  const push = (end: number) => { if (end - start >= minS) reps.push({ index: reps.length + 1, peak: r2(peak), peakT: r2(peakT), startS: r2(start), endS: r2(end), durationS: r2(end - start), output: r2(out), sign }); };
  for (const p of s) {
    if (!inRep && p.kg >= on) { inRep = true; start = p.t; peak = p.kg; peakT = p.t; out = 0; prevT = p.t; }
    else if (inRep) {
      if (p.kg > peak) { peak = p.kg; peakT = p.t; }
      out += Math.max(0, p.kg) * (p.t - prevT); prevT = p.t;
      if (p.kg <= off) { push(p.t); inRep = false; }
    }
  }
  if (inRep) push(s[s.length - 1].t);
  return reps;
}

/** Critical force: mean of the last third of a repeater test's per-rep peaks (plateau). */
export function criticalForce(reps: RepInfo[]): number | null {
  if (reps.length < 6) return null;
  const tail = reps.slice(-Math.max(3, Math.floor(reps.length / 3)));
  return r2(tail.reduce((a, r) => a + r.peak, 0) / tail.length);
}

export function r2(n: number) { return Math.round(n * 100) / 100; }
