import { BleScale, SimScale, type ForceSource, type ScaleStatus } from "./scale";
import { SetRecorder, computeMetrics, criticalForce, detectReps, setRepRules, assignSides, repsFor, performedAt, type SetRecord , displayName, variantKey, sameVariant, type Contraction } from "./metrics";
import { ForceChart } from "./chart";
import { buildProtocol, expand, ProtocolRunner, type Phase } from "./protocols";
import { sounds, Voice, spokenCount } from "./audio";
import { Capacitor } from "@capacitor/core";
import { KeepAwake } from "@capacitor-community/keep-awake";
import { store, profiles } from "./store";
import { exportText, toCSV, samplesCSV, isoDate } from "./export";
import { CamPreview } from "./camera";
import { attachPicker, openPickerFor } from "./picker";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- state ----------
let source: ForceSource | null = null;
let sim: SimScale | null = null;
let liveKg = 0;
let exercises: string[] = [];
let sets: SetRecord[] = [];
let lastSetForExercise: SetRecord | null = null;
let bestOutputForExercise = 0;
let currentMax = 0;
let zoneState: "in" | "out" | null = null;
let beepOn = true;
let ghostOn = localStorage.getItem("ufl.ghostOn") !== "0";
let cam: CamPreview | null = null;
const pref = (k: string, d: string) => localStorage.getItem(k) ?? d;
let calloutEvery = Math.max(1, Number(pref("ufl.calloutEvery", "5")));
let calloutOn = pref("ufl.calloutOn", "1") === "1";
let secBeep = pref("ufl.secBeep", "0") === "1";
let secCount = pref("ufl.secCount", "0") === "1";
let secTimer: ReturnType<typeof setInterval> | null = null;
let lastSec = -1;
const voice = new Voice();
const recorder = new SetRecorder();
const runner = new ProtocolRunner();
const chart = new ForceChart($<HTMLCanvasElement>("chart"));
const progressChart = $<HTMLCanvasElement>("progressChart");

// protocol params per protocol id
const PARAMS: Record<string, { key: string; label: string; def: number }[]> = {
  countdown: [{ key: "total", label: "seconds", def: 60 }],
  ramp: [{ key: "ramp", label: "ramp s", def: 5 }, { key: "hold", label: "hold s", def: 10 }],
  repeaters: [{ key: "reps", label: "reps", def: 6 }, { key: "hold", label: "on s", def: 10 }, { key: "rest", label: "off s", def: 20 }],
  offset: [{ key: "steady", label: "steady for s", def: 5 }, { key: "tol", label: "± kg", def: 0.5 }],
};

// ---------- offset capture mode ----------
// Watches the RAW reading; once it stays within ±tol for `steady` seconds, proposes it as the offset.
let offsetCap: { active: boolean; t0: number; lo: number; hi: number; sum: number; n: number; steady: number; tol: number; spoken: number } | null = null;
function offsetCaptureStart(steady: number, tol: number) {
  offsetCap = { active: true, t0: 0, lo: 0, hi: 0, sum: 0, n: 0, steady, tol, spoken: -1 };
  setBanner("rest", "Hang still…", "");
  voice.say("Hang from the scale and stay still", true);
}
function offsetCaptureFeed(raw: number) {
  const c = offsetCap; if (!c || !c.active) return;
  const now = Date.now();
  if (c.n === 0 || raw < c.lo - c.tol || raw > c.hi + c.tol || raw < 1) {
    // reading moved (or hook empty): restart the window
    const wasCounting = c.n > 0 && (now - c.t0) / 1000 >= 1;
    c.t0 = now; c.lo = raw; c.hi = raw; c.sum = raw; c.n = raw >= 1 ? 1 : 0; c.spoken = -1;
    setBanner("rest", raw < 1 ? "Hang from the scale…" : "Moved — hold still", "");
    if (wasCounting) voice.say("Moved. Hold still", true);
    return;
  }
  c.lo = Math.min(c.lo, raw); c.hi = Math.max(c.hi, raw); c.sum += raw; c.n++;
  const held = (now - c.t0) / 1000;
  const left = Math.max(0, c.steady - held);
  setBanner("rest", `Steady ${raw.toFixed(1)} kg`, `${left.toFixed(1)}`);
  // spoken countdown so you can keep your eyes off the phone
  const sec = Math.ceil(left);
  if (sec !== c.spoken && sec > 0) { c.spoken = sec; voice.say(String(sec), true); if (beepOn) sounds.tick(); }
  if (held >= c.steady) {
    c.active = false;
    const avg = Math.round((c.sum / c.n) * 10) / 10;
    if (beepOn) sounds.go();
    voice.say(`Offset ${avg.toFixed(1)} kilograms?`, true);
    const ok = confirm(`Steady for ${c.steady}s at ${avg.toFixed(1)} kg.\nUse ${avg.toFixed(1)} kg as the offset for ${$<HTMLSelectElement>("exercise").value}?`);
    if (ok) {
      $<HTMLInputElement>("offsetKg").value = avg.toFixed(1);
      localStorage.setItem(`ufl.offset.${$<HTMLSelectElement>("exercise").value}`, String(avg));
      setBanner("rest", `Offset set: ${avg.toFixed(1)} kg`, "");
    } else setBanner("rest", "Offset not changed", "");
    offsetCaptureEnd();
  }
}
function offsetCaptureEnd() {
  offsetCap = null;
  $("btnStop").classList.add("hidden"); $("btnStart").classList.remove("hidden");
  lockInputs(false);
}

// ---------- rep detection rules ----------
function updateRepDetSummary() {
  const st = $<HTMLInputElement>("repStart").value || "35", en = $<HTMLInputElement>("repEnd").value || "20", ms = $<HTMLInputElement>("repMinS").value || "0.6";
  const ref = $<HTMLSelectElement>("repRef").value;
  const custom = $<HTMLInputElement>("repStart").value || $<HTMLInputElement>("repEnd").value || $<HTMLInputElement>("repMinS").value || ref !== "set";
  $("repDetSummary").textContent = `${st} % / ${en} % / ${ms} s · of ${ref === "best" ? "best" : ref === "last" ? "last set" : "set peak"}${custom ? "" : " (default)"}`;
}
function applyRepRules(mine: SetRecord[]) {
  const num = (id: string) => { const v = Number($<HTMLInputElement>(id).value); return v > 0 ? v : undefined; };
  const ref = $<HTMLSelectElement>("repRef").value;
  const bestPeak = mine.reduce((m, s) => Math.max(m, s.peak), 0);
  const last = mine.length ? mine[mine.length - 1] : null;
  const refKg = ref === "best" ? bestPeak : ref === "last" ? (last?.peak ?? 0) : 0;
  setRepRules({ startPct: num("repStart"), endPct: num("repEnd"), minS: num("repMinS"), refKg: refKg > 0 ? refKg : undefined });
}

// ---------- header ----------
function handleValue() { const v = $<HTMLSelectElement>("handle").value; return v === "__custom" ? "" : v; }
function linksValue() { return Math.max(1, Math.floor(Number($<HTMLSelectElement>("links").value) || 1)); }
let rawKg = 0;
function offsetValue() { return Math.max(0, Math.round((Number($<HTMLInputElement>("offsetKg").value) || 0) * 10) / 10); }
function extKgValue() { return Math.max(0, Math.round((Number($<HTMLInputElement>("extKg").value) || 0) * 2) / 2); }
function updateHeader() {
  const ex = $<HTMLSelectElement>("exercise").value || "Choose exercise";
  const side = $<HTMLSelectElement>("side").value, mode = $<HTMLSelectElement>("protocol").value, con = $<HTMLSelectElement>("contraction").value;
  $("hdrExName").textContent = $<HTMLSelectElement>("exercise").value ? displayName(ex, side, con, handleValue(), linksValue(), extKgValue()) : ex;
  $("hdrExMeta").textContent = mode;
}

// ---------- people ----------
function renderProfiles() {
  const cur = profiles.current();
  $("profileSel").innerHTML = profiles.list().map((p) => `<option value="${esc(p.id)}"${p.id === cur.id ? " selected" : ""}>${esc(p.name)}</option>`).join("") + `<option value="__add">+ Add person…</option>`;
  $("profileList").innerHTML = profiles.list().map((p) => `<div class="profile-row"><span class="name">${esc(p.name)}</span>${p.id === cur.id ? `<span class="cur">current</span>` : ""}<button class="sm ghost" data-prename="${esc(p.id)}">Rename</button>${p.id !== "me" ? `<button class="sm ghost" data-pdel="${esc(p.id)}">Delete</button>` : ""}</div>`).join("");
  $("profileList").querySelectorAll<HTMLButtonElement>("[data-prename]").forEach((b) => (b.onclick = async () => {
    const p = profiles.list().find((x) => x.id === b.dataset.prename)!;
    const n = prompt("Name", p.name); if (n && n.trim()) { await profiles.rename(p.id, n); renderProfiles(); }
  }));
  $("profileList").querySelectorAll<HTMLButtonElement>("[data-pdel]").forEach((b) => (b.onclick = async () => {
    const p = profiles.list().find((x) => x.id === b.dataset.pdel)!;
    if (!confirm(`Delete ${p.name} and all of their sets and maxes?`)) return;
    await profiles.remove(p.id); await switchProfile(profiles.current().id);
  }));
}
async function switchProfile(id: string) {
  if (recorder.recording) { alert("Stop the current set first."); renderProfiles(); return; }
  await profiles.select(id);
  sets = await store.sets();
  lastSetForExercise = null; bestOutputForExercise = 0;
  chart.opts.ghost = null;
  await refreshExerciseContext();
  renderHistory(); renderSettings(); renderProfiles();
  $("summary").classList.add("hidden");
}
function personTag() { return profiles.current().name.replace(/[^\w]+/g, "_"); }

// ---------- init ----------
async function init() {
  await profiles.load();
  exercises = await store.exercises();
  sets = await store.sets();
  renderProfiles();
  fillExerciseSelects();
  renderParams();
  await refreshExerciseContext();
  renderHistory();
  renderSettings();
  bindUI();
  autoConnect();
  drawLoop();
  voice.enabled = $<HTMLInputElement>("voiceOn").checked;
}

/** Exercises used in this app (sets or maxes), most recently used first. */
function recentForceExercises(): string[] {
  const last = new Map<string, number>();
  for (const st of sets) last.set(st.exercise, Math.max(last.get(st.exercise) ?? 0, st.startedAt));
  for (const k of Object.keys(maxesCache)) { const ex = k.split("|")[0]; if (!last.has(ex)) last.set(ex, 0); }
  return [...last.entries()].filter(([e]) => exercises.includes(e)).sort((a, b) => b[1] - a[1]).map(([e]) => e);
}
let maxesCache: Record<string, unknown> = {};

async function createExercise(n: string): Promise<boolean> {
  n = n.trim(); if (!n) return false;
  if (!exercises.includes(n)) { exercises.push(n); await store.saveExercises(exercises); }
  fillExerciseSelects(); renderSettings();
  return true;
}

function fillExerciseSelects() {
  setTimeout(updateHeader, 0);
  for (const id of ["exercise", "maxExercise"]) {
    const sel = $<HTMLSelectElement>(id);
    const cur = sel.value;
    sel.innerHTML = exercises.map((e) => `<option>${esc(e)}</option>`).join("");
    if (cur && exercises.includes(cur)) sel.value = cur;
  }
  const h = $<HTMLSelectElement>("histExercise");
  const cur = h.value;
  h.innerHTML = `<option value="">All</option>` + exercises.map((e) => `<option>${esc(e)}</option>`).join("");
  h.value = cur;
}

function renderParams() {
  const pid = $<HTMLSelectElement>("protocol").value;
  const box = $("params");
  const saved: Record<string, number> = JSON.parse(localStorage.getItem(`ufl.params.${pid}`) ?? "{}");
  box.innerHTML = (PARAMS[pid] ?? []).map((p) => `<label>${p.label}<input type="number" data-k="${p.key}" value="${saved[p.key] ?? p.def}" min="${p.key === "tol" ? 0.1 : 1}" step="${p.key === "tol" ? 0.1 : 1}" /></label>`).join("");
  box.querySelectorAll<HTMLInputElement>("input").forEach((i) => (i.oninput = () => { localStorage.setItem(`ufl.params.${pid}`, JSON.stringify(readParams())); $("protocolHelp").textContent = buildProtocol(pid, readParams()).describe; }));
  $("protocolHelp").textContent = buildProtocol(pid, readParams()).describe;
}

function readParams(): Record<string, number> {
  const out: Record<string, number> = {};
  $("params").querySelectorAll<HTMLInputElement>("input").forEach((i) => (out[i.dataset.k!] = Number(i.value) || (i.dataset.k === "tol" ? 0.5 : 1)));
  return out;
}

async function refreshExerciseContext() {
  const ex = $<HTMLSelectElement>("exercise").value;
  const side = $<HTMLSelectElement>("side").value;
  const con = $<HTMLSelectElement>("contraction").value, hd = handleValue(), lk = linksValue(), ek = extKgValue();
  const mine = sets.filter((s) => sameVariant(s, ex, side, con, hd, lk, ek));
  lastSetForExercise = mine.length ? mine[mine.length - 1] : null;
  bestOutputForExercise = mine.reduce((m, s) => Math.max(m, s.output), 0);
  const maxes = await store.maxes();
  // reference for the target zone: all-time best peak, last set's peak, or a recorded Max test
  const bestPeakEver = mine.reduce((m, s) => Math.max(m, s.peak), 0);
  const ref = $<HTMLSelectElement>("zoneRef").value;
  currentMax = ref === "last" ? (lastSetForExercise?.peak ?? 0) : ref === "maxtest" ? (maxes[variantKey(ex, side, con, hd, lk, ek)]?.kg ?? 0) : Math.max(maxes[variantKey(ex, side, con, hd, lk, ek)]?.kg ?? 0, bestPeakEver);
  applyRepRules(mine);
  // previous peak for this exact variant, visible before the set starts
  if (!recorder.recording) {
    const bestPeak = mine.reduce((m, s) => Math.max(m, s.peak), 0);
    $("sPeak").textContent = lastSetForExercise ? fmt(lastSetForExercise.peak) : "–";
    $("dPeak").innerHTML = lastSetForExercise ? `<span class="muted">last · best ${fmt(bestPeak)} kg</span>` : `<span class="muted">no previous set</span>`;
    // alternating sides: previous and best peak per side
    if (side === "altLR" || side === "altRL") {
      const withSides = mine.filter((s) => s.sides);
      const lastS = withSides.length ? withSides[withSides.length - 1].sides! : null;
      const bestL = withSides.reduce((m, s) => Math.max(m, s.sides?.left?.peak ?? 0), 0), bestR = withSides.reduce((m, s) => Math.max(m, s.sides?.right?.peak ?? 0), 0);
      if (lastS) $("dPeak").innerHTML = `<span class="muted">L last ${fmt(lastS.left?.peak ?? 0)} · best ${fmt(bestL)}<br>R last ${fmt(lastS.right?.peak ?? 0)} · best ${fmt(bestR)}</span>`;
    }
  }
  $("zoneMax").textContent = currentMax ? `(${ref === "last" ? "last" : ref === "maxtest" ? "max test" : "best"} ${currentMax.toFixed(1)} kg → ${zoneKg().lo.toFixed(1)}–${zoneKg().hi.toFixed(1)} kg)` : (ref === "maxtest" ? "(no Max test for this exercise yet)" : "(no previous set for this exercise yet)");
  $("sGoal").textContent = bestOutputForExercise ? fmt(bestOutputForExercise) : "–";
  chart.opts.ghost = ghostOn ? (lastSetForExercise?.samples ?? null) : null;
  chart.opts.zone = zoneActive() ? zoneKg() : null;
  if (!recorder.recording) { chart.opts.marks = []; }
}

function zoneActive() { return $<HTMLInputElement>("zoneOn").checked && currentMax > 0; }
function zoneKg() {
  const lo = (Number($<HTMLInputElement>("zoneLo").value) / 100) * currentMax;
  const hi = (Number($<HTMLInputElement>("zoneHi").value) / 100) * currentMax;
  return { lo: Math.min(lo, hi), hi: Math.max(lo, hi) };
}

// ---------- scale connection ----------
async function connect(src: ForceSource) {
  if (source) await source.stop();
  source = src;
  src.onStatus(setStatus);
  src.onSample((raw) => {
    // the simulator produces effort directly; with an offset, pretend that offset (e.g. body weight) is hanging too
    if (sim && source === sim && offsetValue() > 0) raw = { ...raw, kg: Math.max(0, raw.kg + offsetValue()) };
    rawKg = raw.kg;
    if (offsetCap?.active) { offsetCaptureFeed(raw.kg); return; }
    // user offset (e.g. body weight when hanging) is removed from every reading, floored at 0
    const off = offsetValue();
    // live readout shows the signed value (e.g. −18 with an empty hook) so you can see the offset is active;
    // the recorded force curve and metrics are floored at 0
    const signed = raw.kg - off;
    const s = off ? { ...raw, kg: signed } : raw; // signed: the chart shows how far below zero it goes
    liveKg = s.kg;
    if (curStatus === "live") $("statusKg").textContent = off ? `${signed.toFixed(1)} kg (raw ${raw.kg.toFixed(1)})` : `${s.kg.toFixed(1)} kg`;
    recorder.push(s);
    zoneFeedback(Math.max(0, s.kg));
  });
  try {
    await src.start();
    $<HTMLButtonElement>("btnTare").disabled = false;
    $<HTMLButtonElement>("btnStart").disabled = false;
  } catch (e) {
    setStatus("error");
    $("statusText").textContent = (e as Error).message;
    alert("Connect failed: " + (e as Error).message);
  }
}

let curStatus: ScaleStatus = "idle";
function keepAwakeEnabled() { return localStorage.getItem("ufl.keepAwake") !== "0"; }
function applyKeepAwake() {
  if (!Capacitor.isNativePlatform()) return;
  const on = keepAwakeEnabled() && (curStatus === "live" || curStatus === "scanning" || curStatus === "lost");
  (on ? KeepAwake.keepAwake() : KeepAwake.allowSleep()).catch(() => {});
}
function setStatus(s: ScaleStatus) {
  curStatus = s;
  applyKeepAwake();
  $("statusDot").className = `dot ${s}`;
  $("statusPill").className = `pill ${s}`;
  const labels: Record<ScaleStatus, string> = {
    idle: "Not connected",
    scanning: "Listening…",
    live: source instanceof BleScale && source.activeName ? scaleLabel(source.activeName) : "",
    lost: "Lost — retrying…",
    error: "Error",
  };
  $("statusText").textContent = labels[s];
  if (s !== "live") $("statusKg").textContent = "";
  const btn = $<HTMLButtonElement>("btnConnect");
  btn.textContent = s === "live" || s === "scanning" ? "Disconnect" : "Connect scale";
}


// ---------- auto-connect ----------
// On the phone the app listens for the scale by itself (Settings → "Auto-connect");
// the Connect button is only needed to restart after an error or a Disconnect.
function autoConnectEnabled() { return localStorage.getItem("ufl.autoConnect") !== "0"; }
let autoTried = false;
let manualOff = false;
let pausedInBackground = false; // user pressed Disconnect: stay off until they press Connect again
function autoConnect() {
  if (!autoConnectEnabled() || !Capacitor.isNativePlatform()) return;
  if (source instanceof BleScale || sim) return;
  if (manualOff) return;
  if (autoTried && curStatus === "error") return; // don't loop on a hard error (permission denied, BT off)
  autoTried = true;
  const b = new BleScale();
  b.onSeen = () => renderSeen(b);
  $("simPanel").classList.add("hidden");
  connect(b);
}

// ---------- zone feedback ----------
let lastZoneBeep = 0;
function zoneFeedback(kg: number) {
  if (!recorder.recording || !zoneActive()) { zoneState = null; return; }
  const ph = runner.running ? runner.current() : null;
  if (ph && ph.cue === "rest") { zoneState = null; return; }
  const z = zoneKg();
  const inZone = kg >= z.lo && kg <= z.hi;
  const banner = $("phaseBanner");
  if (inZone && zoneState !== "in") { zoneState = "in"; banner.classList.add("inzone"); banner.classList.remove("outzone"); voice.say("in zone"); }
  if (!inZone && zoneState !== "out") {
    zoneState = "out"; banner.classList.add("outzone"); banner.classList.remove("inzone");
    if (kg > 2) voice.say(kg < z.lo ? "more" : "ease off");
    if (beepOn && kg > 2 && Date.now() - lastZoneBeep > 1500) { sounds.outZone(); lastZoneBeep = Date.now(); }
  }
}

// ---------- set control ----------
let lastFinished: SetRecord | null = null;
let preTimer: ReturnType<typeof setInterval> | null = null;
/** Start set = optional spoken countdown, then the real set. */
function startSet() {
  const n = Math.max(0, Math.floor(Number($<HTMLInputElement>("preCount").value) || 0));
  if (!n || $<HTMLSelectElement>("protocol").value === "offset") { beginSet(); return; }
  voice.unlock();
  $("btnStart").classList.add("hidden"); $("btnStop").classList.remove("hidden"); $("btnStop").textContent = "Cancel";
  lockInputs(true);
  let left = n;
  const tick = () => {
    setBanner("rest", "Get ready", String(left));
    if (left > 0) { voice.say(String(left), true); if (beepOn) sounds.tick(); }
  };
  tick();
  preTimer = setInterval(() => {
    left--;
    if (left <= 0) { clearInterval(preTimer!); preTimer = null; $("btnStop").textContent = "Stop"; beginSet(); return; }
    tick();
  }, 1000);
}
function cancelCountdown() {
  if (!preTimer) return false;
  clearInterval(preTimer); preTimer = null;
  $("btnStop").textContent = "Stop"; $("btnStop").classList.add("hidden"); $("btnStart").classList.remove("hidden");
  lockInputs(false); setBanner("rest", "Ready", "");
  return true;
}
function beginSet() {
  lastFinished = null;
  const pid = $<HTMLSelectElement>("protocol").value;
  if (pid === "offset") {
    if (!source) { alert("Connect the scale (or the simulator) first."); return; }
    const pr = readParams();
    $("summary").classList.add("hidden");
    $("btnStart").classList.add("hidden"); $("btnStop").classList.remove("hidden");
    lockInputs(true);
    offsetCaptureStart(Math.max(1, pr.steady || 5), Math.max(0.1, pr.tol || 1));
    return;
  }
  const proto = buildProtocol(pid, readParams());
  $("summary").classList.add("hidden");
  recorder.start();
  voice.unlock();
  startCallouts();
  chart.opts.marks = []; chart.opts.peaks = [];
  const totalS = proto.phases.length ? expand(proto).reduce((a, p) => a + p.seconds, 0) : 60;
  chart.opts.windowS = Math.max(10, Math.ceil(totalS / 10) * 10);
  $("btnStart").classList.add("hidden");
  $("btnStop").classList.remove("hidden");
  lockInputs(true);
  if (proto.phases.length) {
    runner.onPhase = onPhase;
    runner.onTick = onTick;
    runner.onDone = () => stopSet();
    runner.start(proto);
  } else {
    setBanner("work", "Free set — go", "");
    voice.say("Go", true);
    if (beepOn) sounds.go();
  }
}

function onPhase(ph: Phase, idx: number, total: number) {
  setBanner(ph.cue, ph.name, ph.seconds.toFixed(0));
  if (ph.cue === "work") { if (beepOn) sounds.go(); voice.say(ph.name.replace(/\d+\/\d+/, ""), true); chart.opts.marks!.push(recorder.elapsed()); }
  else if (ph.cue === "ramp") { if (beepOn) sounds.go(); voice.say("Build up", true); }
  else { if (idx > 0 && beepOn) sounds.rest(); if (idx > 0) voice.say(idx === total - 1 ? "Done" : "Rest", true); }
}

let lastTickSec = -1;
function onTick(remaining: number, ph: Phase) {
  $("phaseTime").textContent = remaining.toFixed(remaining < 10 ? 1 : 0);
  const sec = Math.ceil(remaining);
  if (sec !== lastTickSec) {
    lastTickSec = sec;
    if (sec <= 3 && sec > 0 && beepOn) sounds.tick();
  }
}

async function stopSet() {
  if (cancelCountdown()) return;
  if (offsetCap) { offsetCaptureEnd(); setBanner("rest", "Offset capture cancelled", ""); return; }
  runner.stop();
  stopCallouts();
  const ex = $<HTMLSelectElement>("exercise").value;
  const side = $<HTMLSelectElement>("side").value as SetRecord["side"];
  const mode = $<HTMLSelectElement>("protocol").value;
  const contraction = $<HTMLSelectElement>("contraction").value as Contraction;
  const rec = recorder.finish({ exercise: ex, side, mode, contraction, handle: handleValue(), links: linksValue(), extKg: extKgValue(), offsetKg: offsetValue() });
  // default the logged reps to the auto-detected count; the user can change it before/after saving
  if (rec && rec.manualReps === undefined && (rec.reps?.length ?? 0) >= 2) rec.manualReps = rec.reps!.length;
  lastFinished = rec; // Train chart now shows the whole set
  $("btnStop").classList.add("hidden");
  $("btnStart").classList.remove("hidden");
  lockInputs(false);
  setBanner("idle", "Done", "—");
  if (beepOn) sounds.done();
  if (!rec) return;
  // Max test: record the best 5-second effort as the new max
  if (mode === "maxtest" && rec.peak > 0) {
    await store.setMax(variantKey(ex, side, contraction, handleValue(), linksValue(), extKgValue()), rec.peak);
    voice.say(`New max ${rec.peak.toFixed(0)} kilos`, true);
  }
  await store.saveSet(rec);
  sets.push(rec);
  await showSummary(rec);
  await refreshExerciseContext();
  renderHistory();
  renderSettings();
}

// One timer handles everything that happens "every second" during work:
// per-second beep, spoken count, and the force callout every N seconds.
function startCallouts() {
  stopCallouts();
  lastSec = -1;
  secTimer = setInterval(() => {
    if (!recorder.recording) return;
    const sec = Math.floor(recorder.elapsed());
    if (sec === lastSec || sec === 0) return;
    lastSec = sec;
    const ph = runner.running ? runner.current() : null;
    if (ph && ph.cue !== "work") return; // rest/ramp phases stay quiet; free sets count from the start
    const forceDue = calloutOn && !zoneActive() && sec % calloutEvery === 0;
    if (secBeep && beepOn) sounds.tick();
    else if (forceDue && beepOn) sounds.tick();
    const parts: string[] = [];
    if (secCount) parts.push(spokenCount(sec));
    if (forceDue) parts.push(liveKg.toFixed(0));
    if (!parts.length) return;
    // don't pile up: a plain count waits if the engine is still talking; a force callout interrupts
    if (!forceDue && voice.speaking()) return;
    voice.say(parts.join(", "), forceDue, true);
  }, 100);
}
function stopCallouts() { if (secTimer) clearInterval(secTimer); secTimer = null; }

function lockInputs(lock: boolean) {
  for (const id of ["exercise", "side", "protocol", "contraction", "handle", "links", "extKg", "offsetKg", "preCount"]) ($(id) as HTMLSelectElement).disabled = lock;
}

function setBanner(cue: string, name: string, time: string) {
  const b = $("phaseBanner");
  b.className = `banner ${cue}`;
  $("phaseName").textContent = name;
  $("phaseTime").textContent = time;
}

// ---------- summary ----------
async function showSummary(rec: SetRecord) {
  const prev = lastSetForExercise;
  const maxes = await store.maxes();
  const other = rec.side === "left" ? "right" : rec.side === "right" ? "left" : null;
  const lines: string[] = [];
  lines.push(line("Person", esc(profiles.current().name)));
  if (rec.extKg) lines.push(line("External load", `+${rec.extKg} kg (not measured by the scale)`));
  if (rec.offsetKg) lines.push(line("Offset", `−${rec.offsetKg} kg subtracted from every reading`));
  if (rec.low !== undefined && rec.low < 0) lines.push(line("Lowest reading", `${rec.low.toFixed(1)} kg — the other arm carried ${(-rec.low).toFixed(1)} kg more than the offset`));
  lines.push(line("Duration", `${rec.durationS.toFixed(1)} s`));
  lines.push(line("Peak force", `${fmt(rec.peak)} kg`, delta(rec.peak, prev?.peak)));
  lines.push(line("Intensity (avg)", `${fmt(rec.avg)} kg`, delta(rec.avg, prev?.avg)));
  lines.push(line("Output (kg·s)", fmt(rec.output), delta(rec.output, prev?.output)));
  lines.push(line("Inroad", `${rec.inroad.toFixed(0)}%`, rec.inroad >= 30 ? `<span class="badge good">deep fatigue</span>` : rec.inroad >= 15 ? `<span class="badge">moderate</span>` : `<span class="badge warn">shallow — stopped early?</span>`));
  if (bestOutputForExercise) lines.push(line("vs. best output", `${((rec.output / bestOutputForExercise) * 100).toFixed(0)}%`, rec.output > bestOutputForExercise ? `<span class="badge good">new best</span>` : ""));
  if (currentMax) lines.push(line("Peak as % of max", `${((rec.peak / currentMax) * 100).toFixed(0)}%`));
  let reps = "";
  if (rec.reps && rec.reps.length) {
    const top = Math.max(...rec.reps.map((r) => r.peak));
    reps = `<div class="muted" style="margin-top:8px">Reps: ${rec.reps.length} · first ${fmt(rec.reps[0].peak)} → last ${fmt(rec.reps[rec.reps.length - 1].peak)} kg · avg rep ${(rec.reps.reduce((a, r) => a + r.durationS, 0) / rec.reps.length).toFixed(1)} s</div>
      <div class="repbars">${rec.reps.map((r) => `<div style="height:${Math.max(4, (r.peak / top) * 100)}%${r.side === "left" ? ";opacity:.75" : ""}"><span>${r.side ? r.side[0].toUpperCase() + " " : ""}${r.peak.toFixed(0)}</span></div>`).join("")}</div>`;
    if (rec.sides && (rec.sides.left || rec.sides.right)) {
      const sd = (nm: string, st?: { reps: number; peak: number; avg: number; output: number }) => st ? line(nm, `${st.reps} rep${st.reps === 1 ? "" : "s"} · peak <b>${fmt(st.peak)}</b> kg · avg ${fmt(st.avg)} · output ${fmt(st.output)}`) : "";
      reps += `<div class="muted" style="margin-top:8px">Per side</div>` + sd("Left", rec.sides.left) + sd("Right", rec.sides.right);
      if (rec.sides.left && rec.sides.right) {
        const a = rec.sides.left.peak, b = rec.sides.right.peak, gap = ((Math.abs(a - b) / Math.max(a, b)) * 100).toFixed(0);
        reps += line("Left/right gap (this set)", `${gap}% (L ${fmt(a)} / R ${fmt(b)})`, Number(gap) > 10 ? `<span class="badge warn">asymmetry</span>` : `<span class="badge good">balanced</span>`);
      }
    }
    const cf = rec.mode === "critical" ? criticalForce(rec.reps) : null;
    if (cf) reps += line("Critical force", `${fmt(cf)} kg${currentMax ? ` (${((cf / currentMax) * 100).toFixed(0)}% of max)` : ""}`);
  }
  let lr = "";
  if (other) {
    const bestOf = (sd: string) => sets.filter((s) => sameVariant(s, rec.exercise, sd, rec.contraction, rec.handle, rec.links, rec.extKg)).reduce((m, s) => Math.max(m, s.peak), 0);
    const a = Math.max(maxes[variantKey(rec.exercise, rec.side, rec.contraction, rec.handle, rec.links, rec.extKg)]?.kg ?? 0, bestOf(rec.side)) || undefined;
    const b = Math.max(maxes[variantKey(rec.exercise, other, rec.contraction, rec.handle, rec.links, rec.extKg)]?.kg ?? 0, bestOf(other)) || undefined;
    if (a && b) {
      const gap = ((Math.abs(a - b) / Math.max(a, b)) * 100).toFixed(0);
      lr = line("Left/right gap", `${gap}% (L ${fmt(rec.side === "left" ? a : b)} / R ${fmt(rec.side === "left" ? b : a)})`, Number(gap) > 10 ? `<span class="badge warn">asymmetry</span>` : `<span class="badge good">balanced</span>`);
    }
  }
  const box = $("summary");
  box.innerHTML = `<h4>${esc(displayName(rec.exercise, rec.side, rec.contraction, rec.handle, rec.links, rec.extKg))} · ${rec.mode}</h4>${lines.join("")}${lr}${reps}
    ${setEditorHtml(rec, "sum")}`;
  box.classList.remove("hidden");
  bindSetEditor(rec, "sum", async () => { await refreshExerciseContext(); renderHistory(); });
}

/** Reps / date / note editor shared by the post-set summary and History detail. */
function setEditorHtml(rec: SetRecord, k: string) {
  const d = isoDate(performedAt(rec));
  return `<div class="editor">
      <label>Reps <input type="number" id="${k}Reps" min="1" step="1" inputmode="numeric" placeholder="1" value="${rec.manualReps ?? ""}" /></label>
      <label>Date performed <input type="date" id="${k}Date" value="${d}" max="${isoDate(Date.now())}" /></label>
      <label class="grow">Note <input type="text" id="${k}Note" placeholder="optional" value="${esc(rec.note ?? "")}" /></label>
      <button class="sm primary" id="${k}Save" type="button">Save</button>
      <span class="muted" id="${k}Msg">${rec.reps?.length ? `auto-detected ${rec.reps.length} — change it if that's wrong` : "blank reps = 1"}</span>
    </div>`;
}
function bindSetEditor(rec: SetRecord, k: string, after: () => Promise<void> | void) {
  const save = async () => {
    const r = Number($<HTMLInputElement>(`${k}Reps`).value);
    rec.manualReps = r > 0 ? Math.round(r) : undefined;
    const dv = $<HTMLInputElement>(`${k}Date`).value;
    if (dv) {
      const [y, m, dd] = dv.split("-").map(Number);
      const t = new Date(rec.startedAt); // keep the time of day, change the day
      rec.performedAt = new Date(y, m - 1, dd, t.getHours(), t.getMinutes(), t.getSeconds()).getTime();
    }
    rec.note = $<HTMLInputElement>(`${k}Note`).value.trim() || undefined;
    await store.updateSet(rec);
    const i = sets.findIndex((s) => s.id === rec.id); if (i >= 0) sets[i] = rec;
    $(`${k}Msg`).textContent = `saved · ${repsFor(rec)} rep${repsFor(rec) === 1 ? "" : "s"} · ${isoDate(performedAt(rec))}`;
    await after();
  };
  $(`${k}Save`).onclick = save;
  for (const id of [`${k}Reps`, `${k}Date`, `${k}Note`]) $<HTMLInputElement>(id).onkeydown = (e) => { if (e.key === "Enter") save(); };
}

function line(k: string, v: string, extra = "") { return `<div class="line"><span>${k}</span><span>${v} ${extra}</span></div>`; }
function delta(now: number, prev?: number) {
  if (!prev) return "";
  const d = ((now - prev) / prev) * 100;
  return `<span class="${d >= 0 ? "d up" : "d down"}">${d >= 0 ? "+" : ""}${d.toFixed(1)}%</span>`;
}

// ---------- draw loop ----------
function drawLoop() {
  const samples = recorder.current();
  const el = recorder.recording ? recorder.elapsed() : (lastFinished?.durationS ?? recorder.elapsed());
  $("liveKg").textContent = liveKg.toFixed(1);
  $("elapsed").textContent = fmtT(el);
  chart.draw(samples, el, liveKg);
  if (recorder.recording && samples.length > 2) {
    const m = computeMetrics(samples);
    $("sPeak").textContent = fmt(m.peak);
    $("sAvg").textContent = fmt(m.avg);
    $("sOut").textContent = fmt(m.output);
    $("sInroad").textContent = `${m.inroad.toFixed(0)}%`;
    const p = lastSetForExercise;
    $("dPeak").innerHTML = m.low < 0 ? `<span class="muted">low ${m.low.toFixed(1)} kg</span> ${delta(m.peak, p?.peak)}` : delta(m.peak, p?.peak);
    $("dAvg").innerHTML = delta(m.avg, p?.avg);
    $("dOut").innerHTML = bestOutputForExercise ? `<span class="muted">${((m.output / bestOutputForExercise) * 100).toFixed(0)}% of goal</span>` : "";
    const sideSel = $<HTMLSelectElement>("side").value, alt = sideSel === "altLR" || sideSel === "altRL";
    const reps = assignSides(detectReps(samples, undefined, { bipolar: alt && offsetValue() > 0 }), sideSel);
    chart.opts.peaks = reps.map((r) => ({ t: r.peakT ?? r.startS, kg: r.peak * (r.sign ?? 1) }));
    $("sReps").textContent = reps.length ? String(reps.length) : "–";
    $("dReps").textContent = reps.length ? `last ${reps[reps.length - 1].peak.toFixed(0)} kg` : "";
  }
  requestAnimationFrame(drawLoop);
}

// ---------- history ----------
let selectedHist: SetRecord | null = null;
function renderHistory() {
  // park the detail panel outside the table before the rows are rebuilt (it may be inside a row)
  $("tab-history").appendChild($("histDetail"));
  const f = $<HTMLSelectElement>("histExercise").value;
  const list = sets.filter((s) => !f || s.exercise === f).slice().sort((a, b) => performedAt(b) - performedAt(a) || b.startedAt - a.startedAt);
  $("histBody").innerHTML = list.map((s) => `<tr data-id="${s.id}" class="${selectedHist?.id === s.id ? "sel" : ""}">
      <td>${new Date(performedAt(s)).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</td>
      <td>${esc(displayName(s.exercise, s.side, s.contraction, s.handle, s.links, s.extKg))}</td>
      <td>${s.mode}</td><td>${repsFor(s)}</td><td>${fmtT(s.durationS)}</td><td>${fmt(s.peak)}</td><td>${fmt(s.avg)}</td><td>${fmt(s.output)}</td><td>${s.inroad.toFixed(0)}%</td>
      <td><button data-del="${s.id}">✕</button></td></tr>`).join("") || `<tr><td colspan="10" class="muted">No sets yet.</td></tr>`;
  $("histBody").querySelectorAll<HTMLTableRowElement>("tr[data-id]").forEach((tr) => {
    tr.onclick = (e) => {
      if ((e.target as HTMLElement).dataset.del) return;
      // tapping the selected row again closes its detail
      selectedHist = selectedHist?.id === tr.dataset.id ? null : (sets.find((s) => s.id === tr.dataset.id) ?? null);
      renderHistory(); showHistDetail();
    };
  });
  // the detail panel lives directly under the selected row, not at the bottom of the list
  const detail = $("histDetail");
  const selRow = selectedHist ? $("histBody").querySelector<HTMLTableRowElement>(`tr[data-id="${selectedHist.id}"]`) : null;
  if (selRow) {
    selRow.insertAdjacentHTML("afterend", `<tr class="detail-row"><td colspan="10"></td></tr>`);
    selRow.nextElementSibling!.firstElementChild!.appendChild(detail);
  } else {
    $("tab-history").appendChild(detail);
  }
  $("histBody").querySelectorAll<HTMLButtonElement>("button[data-del]").forEach((b) => {
    b.onclick = async () => {
      if (!confirm("Delete this set?")) return;
      await store.deleteSet(b.dataset.del!);
      sets = sets.filter((s) => s.id !== b.dataset.del);
      if (selectedHist?.id === b.dataset.del) selectedHist = null;
      renderHistory(); await refreshExerciseContext();
    };
  });
  drawProgress(f ? list.slice().reverse() : []);
}

function showHistDetail() {
  const s = selectedHist;
  const box = $("histDetail");
  if (!s) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = `<h4>${esc(displayName(s.exercise, s.side, s.contraction, s.handle, s.links, s.extKg))} · ${new Date(s.startedAt).toLocaleString()}</h4>
    <div class="chartwrap small"><canvas id="histCanvas"></canvas></div>
    ${line("Peak", `${fmt(s.peak)} kg`)}${line("Intensity", `${fmt(s.avg)} kg`)}${line("Output", fmt(s.output))}${line("Inroad", `${s.inroad.toFixed(0)}%`)}
    ${line("Reps (logged)", String(repsFor(s)))}
    ${s.reps?.length ? line("Auto-detected", `${s.reps.length} (${s.reps.map((r) => `${r.side ? r.side[0].toUpperCase() + " " : ""}${r.peak.toFixed(0)}`).join(", ")} kg)`) : ""}
    ${s.sides?.left ? line("Left", `${s.sides.left.reps} rep${s.sides.left.reps === 1 ? "" : "s"} · peak <b>${fmt(s.sides.left.peak)}</b> kg · avg ${fmt(s.sides.left.avg)} · output ${fmt(s.sides.left.output)}`) : ""}
    ${s.sides?.right ? line("Right", `${s.sides.right.reps} rep${s.sides.right.reps === 1 ? "" : "s"} · peak <b>${fmt(s.sides.right.peak)}</b> kg · avg ${fmt(s.sides.right.avg)} · output ${fmt(s.sides.right.output)}`) : ""}
    ${s.sides?.left && s.sides?.right ? line("Left/right gap", `${((Math.abs(s.sides.left.peak - s.sides.right.peak) / Math.max(s.sides.left.peak, s.sides.right.peak)) * 100).toFixed(0)}% (L ${fmt(s.sides.left.peak)} / R ${fmt(s.sides.right.peak)})`) : ""}
    ${setEditorHtml(s, "hist")}
    <div class="actions-inline" style="margin-top:8px"><button class="sm" id="btnUseGhost">Use as ghost trace</button><button class="sm ghost" id="btnSetCsv">Export samples CSV</button></div>`;
  bindSetEditor(s, "hist", async () => { renderHistory(); await refreshExerciseContext(); });
  const c = new ForceChart($<HTMLCanvasElement>("histCanvas"));
  c.opts.windowS = Math.max(10, Math.ceil(s.durationS / 10) * 10);
  c.opts.peaks = detectReps(s.samples).map((r) => ({ t: r.peakT ?? r.startS, kg: r.peak }));
  c.draw(s.samples, s.durationS, 0);
  $("btnUseGhost").onclick = () => { ghostOn = true; localStorage.setItem("ufl.ghostOn", "1"); $<HTMLInputElement>("ghostOn").checked = true; chart.opts.ghost = s.samples; switchTab("train"); };
  $("btnSetCsv").onclick = () => exportText(`set-${s.id}.csv`, samplesCSV(s), "text/csv");
}

/** Progress chart: peak and intensity per set over time for the filtered exercise. */
function drawProgress(list: SetRecord[]) {
  const wrap = $("progress");
  if (list.length < 2) { wrap.classList.add("hidden"); return; }
  wrap.classList.remove("hidden");
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const W = wrap.clientWidth - 12, H = 160;
  progressChart.width = W * dpr; progressChart.height = H * dpr;
  progressChart.style.width = `${W}px`; progressChart.style.height = `${H}px`;
  const ctx = progressChart.getContext("2d")!; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.documentElement);
  const padL = 36, padR = 8, padT = 10, padB = 18, pw = W - padL - padR, ph = H - padT - padB;
  const max = Math.max(10, ...list.map((s) => s.peak)) * 1.1;
  const x = (i: number) => padL + (i / Math.max(1, list.length - 1)) * pw;
  const y = (v: number) => padT + ph - (v / max) * ph;
  ctx.strokeStyle = css.getPropertyValue("--grid"); ctx.fillStyle = css.getPropertyValue("--muted"); ctx.font = "10px system-ui"; ctx.textAlign = "right";
  for (let i = 0; i <= 4; i++) { const v = (max / 4) * i; ctx.beginPath(); ctx.moveTo(padL, y(v)); ctx.lineTo(W - padR, y(v)); ctx.stroke(); ctx.fillText(v.toFixed(0), padL - 4, y(v) + 3); }
  const series: [keyof SetRecord, string][] = [["peak", css.getPropertyValue("--accent")], ["avg", css.getPropertyValue("--accent2")]];
  for (const [k, color] of series) {
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    list.forEach((s, i) => (i ? ctx.lineTo(x(i), y(s[k] as number)) : ctx.moveTo(x(i), y(s[k] as number))));
    ctx.stroke();
    ctx.fillStyle = color; list.forEach((s, i) => { ctx.beginPath(); ctx.arc(x(i), y(s[k] as number), 3, 0, Math.PI * 2); ctx.fill(); });
  }
  ctx.fillStyle = css.getPropertyValue("--muted"); ctx.textAlign = "left";
  ctx.fillText("peak", padL + 4, padT + 10); ctx.fillStyle = css.getPropertyValue("--accent2"); ctx.fillText("intensity", padL + 36, padT + 10);
}

// ---------- settings ----------
async function renderSettings() {
  const maxes = await store.maxes();
  const rows = Object.entries(maxes).map(([k, v]) => {
    const [ex, side, con, hd, lk, ek] = k.split("|");
    return `<tr><td>${esc(displayName(ex, "both", con, hd, Number((lk ?? "").replace("L", "")) || 0, Number((ek ?? "").replace("E", "")) || 0))}</td><td>${side}</td><td>${fmt(v.kg)}</td><td>${new Date(v.at).toLocaleDateString()}</td><td><button data-mdel="${esc(k)}">✕</button></td></tr>`;
  });
  $("maxBody").innerHTML = rows.join("") || `<tr><td colspan="5" class="muted">No maxes yet.</td></tr>`;
  $("maxBody").querySelectorAll<HTMLButtonElement>("button[data-mdel]").forEach((b) => (b.onclick = async () => {
    await store.deleteMax(b.dataset.mdel!);
    renderSettings(); refreshExerciseContext();
  }));
  $("exList").innerHTML = exercises.map((e) => `<span>${esc(e)}<button data-xren="${esc(e)}" title="Rename">✎</button><button data-xdel="${esc(e)}">✕</button></span>`).join("");
  $("exList").querySelectorAll<HTMLButtonElement>("button[data-xren]").forEach((b) => (b.onclick = async () => {
    const old = b.dataset.xren!; const n = prompt(`Rename "${old}" to:`, old); if (!n || n.trim() === old) return;
    const nn = n.trim();
    if (exercises.includes(nn) && !confirm(`"${nn}" already exists. Merge "${old}" into it? History from both will be combined.`)) return;
    await store.renameExercise(old, nn);
    exercises = await store.exercises(); sets = await store.sets();
    fillExerciseSelects(); $<HTMLSelectElement>("exercise").value = nn; renderSettings(); renderHistory(); await refreshExerciseContext();
  }));
  $("exList").querySelectorAll<HTMLButtonElement>("button[data-xdel]").forEach((b) => (b.onclick = async () => {
    exercises = exercises.filter((e) => e !== b.dataset.xdel); await store.saveExercises(exercises); fillExerciseSelects(); renderSettings();
  }));
}

// ---------- UI binding ----------
function switchTab(name: string) {
  document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll<HTMLElement>(".tab").forEach((t) => t.classList.toggle("active", t.id === `tab-${name}`));
  if (name === "train") chart.resize();
  if (name === "history") renderHistory();
}

function bindUI() {
  document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => (b.onclick = () => switchTab(b.dataset.tab!)));
  // header shows the current exercise; tap to change
  $("hdrExercise").onclick = () => { if (!recorder.recording) openPickerFor($<HTMLSelectElement>("exercise")); };
  for (const id of ["exercise", "side", "protocol", "contraction", "handle", "links", "extKg"]) $(id).addEventListener("change", updateHeader);
  updateHeader();
  // scale chooser (Settings → Scale)
  const knownScales: Record<string, string> = JSON.parse(localStorage.getItem("ufl.scales") ?? "{}");
  $<HTMLSelectElement>("scaleSel").innerHTML = `<option value="">Auto — first scale heard</option>` + Object.entries(knownScales).map(([id, nm]) => `<option value="${esc(id)}">${esc(scaleLabel(nm))} · ${esc(nm)} (${esc(id.slice(-5))})</option>`).join("");
  $<HTMLSelectElement>("scaleSel").value = localStorage.getItem("ufl.scaleId") ?? "";
  $("scaleSel").onchange = () => {
    const v = $<HTMLSelectElement>("scaleSel").value;
    if (v) localStorage.setItem("ufl.scaleId", v); else localStorage.removeItem("ufl.scaleId");
    if (source instanceof BleScale) { source.useDevice(v || null); setStatus("scanning"); }
  };
  $("btnConnect").onclick = async () => {
    if (source instanceof BleScale && (curStatus === "live" || curStatus === "scanning")) {
      await source.stop(); source = null; setStatus("idle"); manualOff = true; return;
    }
    manualOff = false;
    $("simPanel").classList.add("hidden"); sim = null;
    const b = new BleScale();
    b.onSeen = () => { renderSeen(b); renderScaleList(b); };
    b.preferredId = localStorage.getItem("ufl.scaleId") || null;
    b.onDevice = (_id, nm) => { $("statusText").textContent = scaleLabel(nm); renderScaleList(b); };
    connect(b);
  };
  $("btnSim").onclick = () => { sim = new SimScale(); sim.exact = $<HTMLInputElement>("simExact").checked; $("simPanel").classList.remove("hidden"); connect(sim); };
  $<HTMLInputElement>("simExact").onchange = (e) => {
    const on = (e.target as HTMLInputElement).checked;
    if (sim) sim.exact = on;
    $("simHelp").textContent = on ? "Reading tracks the slider exactly." : 'Slide up to "push", back to 0 to rest. Fatigue is simulated.';
  };
  $("btnTare").onclick = () => source?.tare();
  $("btnStart").onclick = startSet;
  $("profileSel").onchange = async () => {
    const v = $<HTMLSelectElement>("profileSel").value;
    if (v === "__add") { const n = prompt("Person's name"); if (n && n.trim()) { await profiles.add(n); await switchProfile(profiles.current().id); } else renderProfiles(); return; }
    await switchProfile(v);
  };
  const addProfile = async () => { const n = $<HTMLInputElement>("newProfile").value.trim(); if (!n) return; await profiles.add(n); $<HTMLInputElement>("newProfile").value = ""; await switchProfile(profiles.current().id); };
  $("btnAddProfile").onclick = addProfile;
  $<HTMLInputElement>("newProfile").onkeydown = (e) => { if (e.key === "Enter") addProfile(); };
  $<HTMLInputElement>("camOn").checked = localStorage.getItem("ufl.camOn") === "1";
  const applyCam = async () => {
    const on = $<HTMLInputElement>("camOn").checked;
    localStorage.setItem("ufl.camOn", on ? "1" : "0");
    if (on) {
      if (!navigator.mediaDevices?.getUserMedia) { alert("Camera not available here."); $<HTMLInputElement>("camOn").checked = false; return; }
      cam ??= new CamPreview($<HTMLVideoElement>("camVideo"));
      try { await cam.start(); $("camPip").classList.remove("hidden"); $("btnCamFlip").classList.remove("hidden"); }
      catch (e) { alert("Camera failed: " + (e as Error).message + "\nAllow the Camera permission for Iso Force in Android settings."); $<HTMLInputElement>("camOn").checked = false; }
    } else { cam?.stop(); $("camPip").classList.add("hidden"); $("btnCamFlip").classList.add("hidden"); }
  };
  $("camOn").onchange = applyCam;
  if ($<HTMLInputElement>("camOn").checked) applyCam();
  $("btnCamFlip").onclick = () => cam?.flip();
  // draggable picture-in-picture; a tap (no movement) toggles the size
  const pip = $("camPip");
  const savedPos = localStorage.getItem("ufl.pipPos");
  if (savedPos) { const [l, t] = savedPos.split(",").map(Number); pip.style.left = `${l}px`; pip.style.top = `${t}px`; }
  let drag: { x: number; y: number; l: number; t: number; moved: boolean } | null = null;
  pip.onpointerdown = (e) => { const r = pip.getBoundingClientRect(); drag = { x: e.clientX, y: e.clientY, l: r.left, t: r.top, moved: false }; pip.setPointerCapture(e.pointerId); };
  pip.onpointermove = (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) drag.moved = true;
    if (!drag.moved) return;
    const r = pip.getBoundingClientRect();
    const l = Math.min(window.innerWidth - r.width, Math.max(0, drag.l + dx)), t = Math.min(window.innerHeight - r.height, Math.max(0, drag.t + dy));
    pip.style.left = `${l}px`; pip.style.top = `${t}px`;
  };
  pip.onpointerup = () => {
    if (!drag) return;
    if (drag.moved) { const r = pip.getBoundingClientRect(); localStorage.setItem("ufl.pipPos", `${Math.round(r.left)},${Math.round(r.top)}`); }
    else pip.classList.toggle("large");
    drag = null;
  };
  $("btnStop").onclick = stopSet;
  $<HTMLInputElement>("simEffort").oninput = (e) => { const v = Number((e.target as HTMLInputElement).value); if (sim) sim.effort = v; $("simVal").textContent = String(v); };
  $("exercise").onchange = refreshExerciseContext;
  attachPicker($<HTMLSelectElement>("exercise"), { recent: recentForceExercises, all: () => exercises, onCreate: createExercise });
  attachPicker($<HTMLSelectElement>("maxExercise"), { recent: recentForceExercises, all: () => exercises, onCreate: createExercise });
  attachPicker($<HTMLSelectElement>("histExercise"), { recent: recentForceExercises, all: () => exercises, allOption: { value: "", label: "All exercises" } });
  $("btnNewEx").onclick = () => { $("newExBox").classList.remove("hidden"); $<HTMLInputElement>("newExName").focus(); };
  $("btnNewExCancel").onclick = () => { $("newExBox").classList.add("hidden"); $<HTMLInputElement>("newExName").value = ""; };
  const saveNewEx = async () => {
    const n = $<HTMLInputElement>("newExName").value.trim();
    if (!n) return;
    if (!exercises.includes(n)) { exercises.push(n); await store.saveExercises(exercises); }
    fillExerciseSelects();
    $<HTMLSelectElement>("exercise").value = n;
    $("newExBox").classList.add("hidden"); $<HTMLInputElement>("newExName").value = "";
    renderSettings(); await refreshExerciseContext();
  };
  $("btnNewExSave").onclick = saveNewEx;
  $<HTMLInputElement>("newExName").onkeydown = (e) => { if (e.key === "Enter") saveNewEx(); };
  $("side").onchange = refreshExerciseContext;
  $("contraction").onchange = refreshExerciseContext;
  // rep-detection rules are stored per exercise; blank = default 35 / 20 / 0.6 relative to the set's peak
  const repKey = () => `ufl.repdet.${$<HTMLSelectElement>("exercise").value}`;
  const loadRepDet = () => {
    const r = JSON.parse(localStorage.getItem(repKey()) ?? "{}");
    $<HTMLInputElement>("repStart").value = r.start ?? ""; $<HTMLInputElement>("repEnd").value = r.end ?? ""; $<HTMLInputElement>("repMinS").value = r.minS ?? "";
    $<HTMLSelectElement>("repRef").value = r.ref ?? "set";
    updateRepDetSummary();
  };
  const saveRepDet = () => {
    const r = { start: $<HTMLInputElement>("repStart").value, end: $<HTMLInputElement>("repEnd").value, minS: $<HTMLInputElement>("repMinS").value, ref: $<HTMLSelectElement>("repRef").value };
    if (!r.start && !r.end && !r.minS && r.ref === "set") localStorage.removeItem(repKey()); else localStorage.setItem(repKey(), JSON.stringify(r));
    updateRepDetSummary(); refreshExerciseContext();
  };
  for (const id of ["repStart", "repEnd", "repMinS"]) $(id).oninput = saveRepDet;
  $("repRef").onchange = saveRepDet;
  $("btnRepReset").onclick = () => { localStorage.removeItem(repKey()); loadRepDet(); refreshExerciseContext(); };
  $("exercise").addEventListener("change", loadRepDet);
  setTimeout(loadRepDet, 0);
  $<HTMLSelectElement>("zoneRef").value = localStorage.getItem("ufl.zoneRef") ?? "best";
  $("zoneRef").onchange = () => { localStorage.setItem("ufl.zoneRef", $<HTMLSelectElement>("zoneRef").value); refreshExerciseContext(); };
  // links are remembered per exercise
  const linksFor = (ex: string) => Math.max(1, Number(localStorage.getItem(`ufl.links.${ex}`) ?? "1") || 1);
  const loadLinks = () => { $<HTMLSelectElement>("links").value = String(Math.min(8, linksFor($<HTMLSelectElement>("exercise").value))); };
  $("exercise").addEventListener("change", () => { loadLinks(); updateHeader(); });
  $("extKg").oninput = () => { updateHeader(); refreshExerciseContext(); };
  // offset: remembered per exercise; "Set from current" captures the live raw reading
  const offsetFor = (ex: string) => Number(localStorage.getItem(`ufl.offset.${ex}`) ?? "0") || 0;
  const loadOffset = () => { $<HTMLInputElement>("offsetKg").value = String(offsetFor($<HTMLSelectElement>("exercise").value)); };
  $("exercise").addEventListener("change", loadOffset);
  setTimeout(loadOffset, 0);
  const simRange = () => {
    const el = $<HTMLInputElement>("simEffort"), off = offsetValue();
    el.min = off > 0 ? "-300" : "0"; el.max = "300";
    $("simRangeNote").textContent = off > 0 ? `−300 … +300 kg relative to the ${off} kg offset (negative = the other arm unloading the scale)` : "";
  };
  simRange();
  $("offsetKg").oninput = () => { localStorage.setItem(`ufl.offset.${$<HTMLSelectElement>("exercise").value}`, String(offsetValue())); simRange(); };
  $("exercise").addEventListener("change", () => setTimeout(simRange, 0));
  $("btnOffsetNow").onclick = () => {
    if (curStatus !== "live" && !sim) { alert("Connect the scale (or the simulator) first, then hang from it and tap again."); return; }
    $<HTMLInputElement>("offsetKg").value = (Math.round(rawKg * 10) / 10).toFixed(1);
    localStorage.setItem(`ufl.offset.${$<HTMLSelectElement>("exercise").value}`, String(offsetValue()));
  };
  $("links").onchange = () => { localStorage.setItem(`ufl.links.${$<HTMLSelectElement>("exercise").value}`, String(linksValue())); updateHeader(); refreshExerciseContext(); };
  setTimeout(loadLinks, 0);
  $<HTMLInputElement>("preCount").value = localStorage.getItem("ufl.preCount") ?? "10";
  $("preCount").onchange = () => localStorage.setItem("ufl.preCount", String(Math.max(0, Number($<HTMLInputElement>("preCount").value) || 0)));
  // handle: remembered; "Other…" asks for a name and adds it to the list
  const hsel = $<HTMLSelectElement>("handle");
  const savedHandle = localStorage.getItem("ufl.handle") ?? "";
  if (savedHandle && ![...hsel.options].some((o) => o.value === savedHandle)) hsel.insertAdjacentHTML("beforeend", `<option>${esc(savedHandle)}</option>`);
  hsel.value = savedHandle;
  const customs: string[] = JSON.parse(localStorage.getItem("ufl.handles") ?? "[]");
  for (const c of customs) if (![...hsel.options].some((o) => o.value === c)) hsel.insertAdjacentHTML("beforeend", `<option>${esc(c)}</option>`);
  hsel.onchange = () => {
    if (hsel.value === "__custom") {
      const n = (prompt("Handle / attachment name") ?? "").trim();
      if (!n) { hsel.value = localStorage.getItem("ufl.handle") ?? ""; return; }
      if (![...hsel.options].some((o) => o.value === n)) { hsel.insertAdjacentHTML("beforeend", `<option>${esc(n)}</option>`); customs.push(n); localStorage.setItem("ufl.handles", JSON.stringify(customs)); }
      hsel.value = n;
    }
    localStorage.setItem("ufl.handle", hsel.value); updateHeader(); refreshExerciseContext();
  };
  $("protocol").onchange = () => renderParams();
  $("params").oninput = () => ($("protocolHelp").textContent = buildProtocol($<HTMLSelectElement>("protocol").value, readParams()).describe);
  for (const id of ["zoneOn", "zoneLo", "zoneHi"]) $(id).oninput = refreshExerciseContext;
  $<HTMLInputElement>("ghostOn").checked = ghostOn;
  $<HTMLInputElement>("ghostOn").onchange = (e) => { ghostOn = (e.target as HTMLInputElement).checked; localStorage.setItem("ufl.ghostOn", ghostOn ? "1" : "0"); refreshExerciseContext(); };
  $("histExercise").onchange = renderHistory;
  $("btnCsv").onclick = () => exportText(`isoforce-${personTag()}-${today()}.csv`, toCSV(sets, profiles.current().name), "text/csv");
  $("btnJson").onclick = () => exportText(`isoforce-${personTag()}-${today()}.json`, JSON.stringify({ person: profiles.current().name, sets }, null, 1), "application/json");
  $<HTMLInputElement>("voiceOn").onchange = (e) => (voice.enabled = (e.target as HTMLInputElement).checked);
  $<HTMLInputElement>("keepAwake").checked = keepAwakeEnabled();
  $<HTMLInputElement>("keepAwake").onchange = (e) => { localStorage.setItem("ufl.keepAwake", (e.target as HTMLInputElement).checked ? "1" : "0"); applyKeepAwake(); };
  $<HTMLInputElement>("autoConnect").checked = autoConnectEnabled();
  $<HTMLInputElement>("autoConnect").onchange = (e) => { localStorage.setItem("ufl.autoConnect", (e.target as HTMLInputElement).checked ? "1" : "0"); autoTried = false; autoConnect(); };
  // resume listening when the app comes back to the foreground
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "hidden") {
      // Don't burn CPU/battery scanning while the app is in the background (a set in progress keeps it).
      if (source instanceof BleScale && !recorder.recording) { await source.stop(); source = null; setStatus("idle"); pausedInBackground = true; }
      return;
    }
    if (pausedInBackground || curStatus === "idle" || curStatus === "error") { pausedInBackground = false; autoTried = false; autoConnect(); }
  });
  voice.rate = Number(pref("ufl.voiceRate", "1.2")) || 1.2; voice.pitch = Number(pref("ufl.voicePitch", "1")) || 1;
  const bindVoiceNum = (id: string, key: string, set: (v: number) => void, cur: number) => {
    const el = $<HTMLInputElement>(id); el.value = String(cur); $(id + "Val").textContent = cur.toFixed(1) + "×";
    el.oninput = () => { const v = Number(el.value); set(v); localStorage.setItem(key, String(v)); $(id + "Val").textContent = v.toFixed(1) + "×"; };
  };
  bindVoiceNum("voiceRate", "ufl.voiceRate", (v) => (voice.rate = v), voice.rate);
  bindVoiceNum("voicePitch", "ufl.voicePitch", (v) => (voice.pitch = v), voice.pitch);
  $<HTMLInputElement>("beepOn").onchange = (e) => (beepOn = (e.target as HTMLInputElement).checked);
  $<HTMLInputElement>("calloutEvery").value = String(calloutEvery);
  $<HTMLInputElement>("calloutEvery").onchange = (e) => { calloutEvery = Math.max(1, Number((e.target as HTMLInputElement).value) || 1); localStorage.setItem("ufl.calloutEvery", String(calloutEvery)); };
  const bindPref = (id: string, key: string, set: (v: boolean) => void, cur: boolean) => {
    const el = $<HTMLInputElement>(id); el.checked = cur;
    el.onchange = () => { set(el.checked); localStorage.setItem(key, el.checked ? "1" : "0"); };
  };
  bindPref("calloutOn", "ufl.calloutOn", (v) => (calloutOn = v), calloutOn);
  bindPref("secBeep", "ufl.secBeep", (v) => (secBeep = v), secBeep);
  bindPref("secCount", "ufl.secCount", (v) => (secCount = v), secCount);
  // show what was said, and wake the speech engine on any tap
  let saidTimer: ReturnType<typeof setTimeout> | null = null;
  voice.onSpeak = (t) => { const el = $("said"); el.textContent = `🔊 ${t}`; el.classList.add("on"); if (saidTimer) clearTimeout(saidTimer); saidTimer = setTimeout(() => el.classList.remove("on"), 900); };
  document.addEventListener("pointerdown", () => voice.unlock(), { once: true });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") voice.reset(); });
  $("btnTestVoice").onclick = async () => {
    voice.reset();
    const st = $("voiceStatus");
    st.textContent = await voice.status();
    voice.say("Force lab voice check, 1, 2, 3", true);
  };
  $("btnSetMax").onclick = async () => {
    const kg = Number($<HTMLInputElement>("maxKg").value);
    if (!kg) return;
    await store.setMax(variantKey($<HTMLSelectElement>("maxExercise").value, $<HTMLSelectElement>("maxSide").value), kg);
    $<HTMLInputElement>("maxKg").value = ""; renderSettings(); refreshExerciseContext();
  };
  $("btnAddEx").onclick = async () => {
    const n = $<HTMLInputElement>("newEx").value.trim();
    if (!n || exercises.includes(n)) return;
    exercises.push(n); await store.saveExercises(exercises); $<HTMLInputElement>("newEx").value = ""; fillExerciseSelects(); renderSettings();
  };
}

function scaleLabel(nm: string) { return /^(UY|IF_ISO)/i.test(nm) ? "ESP32 scale" : nm || "scale"; }
let scaleListAt = 0;
function renderScaleList(b: BleScale) {
  const now = Date.now(); if (now - scaleListAt < 1000) return; scaleListAt = now;
  const sel = $<HTMLSelectElement>("scaleSel");
  const pref = localStorage.getItem("ufl.scaleId") ?? "";
  const devs = [...b.seen.values()].filter((d) => d.kg !== null);
  const known: Record<string, string> = JSON.parse(localStorage.getItem("ufl.scales") ?? "{}");
  for (const d of devs) known[d.id] = d.name || d.id;
  localStorage.setItem("ufl.scales", JSON.stringify(known));
  sel.innerHTML = `<option value="">Auto — first scale heard</option>` + Object.entries(known).map(([id, nm]) => `<option value="${esc(id)}">${esc(scaleLabel(nm))} · ${esc(nm)} (${esc(id.slice(-5))})${b.activeId === id ? " — active" : ""}</option>`).join("");
  sel.value = pref;
}
let seenRenderAt = 0;
function renderSeen(b: BleScale) {
  const now = Date.now();
  if (now - seenRenderAt < 1000) return;
  if ($("tab-settings").classList.contains("active") === false) return;
  seenRenderAt = now;
  const rows = [...b.seen.values()].sort((a, c) => c.t - a.t).slice(0, 12);
  $("seenBody").innerHTML = rows.map((d) => `<tr><td>${esc(d.name || "(no name)")}<br><small class="muted">${esc(d.id)}</small></td><td>${d.rssi}</td><td>${esc(d.keys || "–")}</td><td style="white-space:normal;font-family:monospace;font-size:11px">${esc(d.hex || "–")}</td><td>${d.kg === null ? "–" : d.kg.toFixed(2)}</td></tr>`).join("") || `<tr><td colspan="5" class="muted">Listening… nothing heard yet.</td></tr>`;
}

// ---------- utils ----------
function fmt(n: number) { return n >= 100 ? n.toFixed(0) : n.toFixed(1); }
function fmtT(t: number) { const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}:${s.toString().padStart(2, "0")}`; }
function today() { return new Date().toISOString().slice(0, 10); }
function esc(s: string) { return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!)); }

init();
