import assert from "node:assert/strict";
import test from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { auditCovers, DYNAMIC_RESERVE_CAP, measureReserveShadow, reserveWeightOf, riskOf } from "../src/poda/terminal/reserve-shadow.js";

let id = 0;
function rec(slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
  id += 1;
  const writing = slot.startsWith("work") || slot.startsWith("design") || slot.startsWith("icon") || slot.startsWith("voice");
  return {
    v: 1,
    at: new Date(Date.parse("2026-12-30T10:00:00.000Z") + id * 60_000).toISOString(),
    kind: "run",
    parent: "poda-terminal:abc:1",
    asked: slot,
    slot,
    words: [],
    needHash: `h${id}`,
    files: 0,
    labels: [],
    runId: `IDU-${id}`,
    ranSlot: slot,
    harness: "opencode",
    model: "m",
    ok: true,
    outcome: "finished",
    durationMs: 1000,
    tokens: { input: 100, output: 20 },
    wrote: writing,
    changed: writing ? ["src/a.ts"] : [],
    ...fields,
  };
}
const cleanAudit = (slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord =>
  rec(slot, { ranSlot: slot, wrote: false, changed: [], labels: [], verdict: "clean", clean: true, ok: true, outcome: "finished", ...fields });
const write = (slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord => rec(slot, { wrote: true, ...fields });

test("863 shadow: no writers means all three policies are identical and set nothing aside", () => {
  const history: PodaDelegationRecord[] = [
    rec("explore-1", { startedAt: "2026-12-30T10:01:00.000Z" }),
    cleanAudit("audit-1", { startedAt: "2026-12-30T10:02:00.000Z" }),
  ];
  const measure = measureReserveShadow(history);
  for (const policy of ["current", "reserved", "dynamic"] as const) {
    const metrics = measure.policies[policy];
    assert.equal(metrics.turns, 1);
    assert.equal(metrics.admittedRuns, 2);
    assert.equal(metrics.rejectedRuns, 0);
    assert.equal(metrics.reservedCreated, 0);
    assert.equal(metrics.reservedWasted, 0);
    assert.equal(metrics.pendingAudits, 0);
    assert.equal(metrics.quality.unaudited, 0);
  }
  assert.deepEqual(measure.policies.current, { ...measure.policies.reserved, policy: "current" });
});

test("863 shadow: one writer sets aside one audit place and the covering audit uses it", () => {
  const work = write("work-1", {
    runId: "IDU-w1",
    startedAt: "2026-12-30T10:01:00.000Z",
    changed: ["src/a.ts"],
    fileHashes: { "src/a.ts": "h1" },
  });
  const audit = cleanAudit("audit-1", {
    startedAt: "2026-12-30T10:02:00.000Z",
    reviewed: ["IDU-w1"],
    evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h1" } },
  });
  const measure = measureReserveShadow([work, audit]);
  assert.equal(measure.policies.current.reservedCreated, 0);
  assert.equal(measure.policies.current.pendingAudits, 0);
  assert.equal(measure.policies.current.quality.verified, 1);
  for (const policy of ["reserved", "dynamic"] as const) {
    const metrics = measure.policies[policy];
    assert.equal(metrics.admittedRuns, 2);
    assert.equal(metrics.reservedCreated, 1);
    assert.equal(metrics.reservedConsumed, 1);
    assert.equal(metrics.reservedWasted, 0);
    assert.equal(metrics.pendingAudits, 0);
    assert.equal(metrics.quality.verified, 1);
  }
  assert.equal(auditCovers(work, audit), true);
});

test("863 shadow: several writers, risk adjusts dynamic places up to its cap, and nothing is random", () => {
  const w1 = write("work-1", { startedAt: "2026-12-30T10:01:00.000Z", changed: ["src/a.ts"] });
  const w2 = write("work-2", {
    startedAt: "2026-12-30T10:02:00.000Z",
    changed: ["src/auth/x.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
    outcome: "failed",
    ok: false,
  });
  const w3 = write("work-3", { startedAt: "2026-12-30T10:03:00.000Z", changed: ["a.ts", "b.ts", "c.ts", "d.ts"] });
  const w4 = write("work-4", { startedAt: "2026-12-30T10:04:00.000Z", changed: ["a.ts"] });
  const history = [w1, w2, w3, w4];
  assert.equal(reserveWeightOf(w1), 1);
  assert.equal(reserveWeightOf(w2), 2, "five files, a sensitive zone and a failed run raise it to a second place");
  assert.equal(reserveWeightOf(w3), 2, "four changed files reach risk 3");
  assert.equal(riskOf(w2, () => 500).size, 2, "a known size adds points");
  const measure = measureReserveShadow(history);
  assert.equal(measure.policies.reserved.reservedCreated, 4);
  assert.equal(measure.policies.reserved.reservedPeak, 4);
  assert.equal(measure.policies.dynamic.reservedCreated, 1 + 2 + 2 + 1);
  assert.equal(measure.policies.dynamic.reservedPeak, DYNAMIC_RESERVE_CAP);
  assert.equal(measure.policies.dynamic.reservedWasted, DYNAMIC_RESERVE_CAP);
  assert.equal(measure.policies.dynamic.pendingAudits, 4);
  assert.deepEqual(measureReserveShadow(history), measure, "same facts always give the same result");
});

test("863 shadow: a turn that reaches 12 fits under current and some runs do not fit under reserve policies", () => {
  const base = Date.parse("2026-12-30T10:00:00.000Z");
  const start = (n: number) => new Date(base + n * 60_000).toISOString();
  const history: PodaDelegationRecord[] = [
    write("work-1", { startedAt: start(1) }),
    write("work-2", { startedAt: start(2) }),
    write("work-3", { startedAt: start(3) }),
    write("work-4", { startedAt: start(4) }),
    write("work-5", { startedAt: start(5) }),
    ...Array.from({ length: 7 }, (_, index) => rec("explore-1", { runId: `IDU-r${index}`, startedAt: start(6 + index) })),
  ];
  const measure = measureReserveShadow(history);
  const current = measure.policies.current;
  assert.equal(current.admittedRuns, 12);
  assert.equal(current.rejectedRuns, 0);
  assert.equal(current.pendingAudits, 5);
  assert.equal(current.quality.unaudited, 5);
  const reserved = measure.policies.reserved;
  assert.equal(reserved.admittedRuns, 7, "five writers set aside five places, leaving room for two more starts");
  assert.equal(reserved.rejectedRuns, 5);
  assert.equal(reserved.rejectedByReservation, 5);
  assert.equal(reserved.rejectedRoles.other, 5);
  assert.equal(reserved.reservedWasted, 5);
  assert.equal(reserved.turnsWithWastedReserve, 1);
  assert.equal(reserved.pendingAudits, 5);
});

test("863 shadow: audit with findings, correction and clean re-audit are counted as rework and re-audit", () => {
  const w1 = write("work-1", {
    runId: "IDU-w1",
    startedAt: "2026-12-30T10:01:00.000Z",
    changed: ["src/a.ts"],
    fileHashes: { "src/a.ts": "h1" },
  });
  const defective = cleanAudit("audit-1", {
    runId: "IDU-a1",
    startedAt: "2026-12-30T10:02:00.000Z",
    audited: "IDU-w1",
    labels: ["defects"],
    verdict: "defects",
    findings: { new: 1, repeated: 0, corrected: 0 },
    clean: undefined,
  });
  const w2 = write("work-2", {
    runId: "IDU-w2",
    startedAt: "2026-12-30T10:03:00.000Z",
    changed: ["src/a.ts"],
    fileHashes: { "src/a.ts": "h2" },
  });
  const clean = cleanAudit("audit-2", {
    runId: "IDU-a2",
    startedAt: "2026-12-30T10:04:00.000Z",
    reviewed: ["IDU-w2"],
    evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h2" } },
  });
  const measure = measureReserveShadow([w1, defective, w2, clean]);
  for (const policy of ["current", "reserved", "dynamic"] as const) {
    const metrics = measure.policies[policy];
    assert.equal(metrics.quality.auditedWithDefects, 1);
    assert.equal(metrics.quality.verified, 1);
    assert.equal(metrics.reworkJobs, 1);
    assert.equal(metrics.reworkReaudited, 1);
    assert.equal(metrics.reworkNoLaterAudit, 0);
  }
});

test("863 shadow: incomplete records and another screen are kept apart and gaps are stated, never filled as zero", () => {
  const incomplete: PodaDelegationRecord = {
    v: 1,
    at: "2026-12-30T11:00:00.000Z",
    kind: "run",
    parent: "poda-terminal:other:1",
    asked: "work",
    slot: "work-1",
    words: [],
    needHash: "x",
    files: 0,
    labels: [],
    wrote: true,
    ok: true,
  };
  const other = rec("explore-1", { parent: "poda-terminal:other:1", runId: "IDU-other", startedAt: "2026-12-30T11:01:00.000Z", durationMs: undefined, tokens: null });
  const first = write("work-1", { runId: "IDU-first", startedAt: "2026-12-30T10:01:00.000Z" });
  const measure = measureReserveShadow([first, incomplete, other]);
  assert.equal(measure.policies.current.turns, 2, "same turn number on another screen is another turn");
  assert.equal(measure.policies.current.admittedRuns, 3);
  assert.equal(measure.policies.current.tokenUnknownRuns, 2, "both records without tokens count as unknown, never as zero");
  assert.equal(measure.policies.current.costUnknownRuns, 3);
  assert.equal(measure.policies.current.durationUnknownRuns, 2);
  assert.equal(measure.gaps.startedWithoutStartedAt, 1);
  assert.equal(measure.gaps.startedWithoutOutcomeField, 1);
  assert.equal(measure.gaps.turnsWithoutTurnRecord, 2);
  assert.equal(measure.gaps.runsWithoutDuration, 2);
  assert.equal(measure.gaps.runsWithoutTokens, 2);
  assert.equal(measure.gaps.writingWithoutChangedField, 1);
  assert.equal(measure.gaps.nonStandardParents, 0);
  const global = rec("explore-2", { parent: "another-screen:1", startedAt: "2026-12-30T12:00:00.000Z" });
  assert.equal(measureReserveShadow([global]).gaps.nonStandardParents, 1);
});

test("863 shadow: result keeps only aggregate counts, no path, id or account, and long missions are split", () => {
  const parent = "poda-terminal:secret-screen:1";
  const work = write("work-1", {
    runId: "IDU-secret-id",
    parent,
    startedAt: "2026-12-30T10:01:00.000Z",
    changed: ["src/private-auth/secret.ts"],
    accounting: {
      version: 1,
      harness: "opencode",
      newInput: 100,
      inputTotal: 100,
      cacheRead: 0,
      cacheWrite: 0,
      outputVisible: 10,
      reasoning: 0,
      costUsd: 0.5,
      costOrigin: "opencode",
      cacheAccounting: "separate",
      reasoningAccounting: "separate",
    },
  });
  const turn1: PodaDelegationRecord = {
    v: 1,
    at: "2026-12-30T10:00:00.000Z",
    kind: "turn",
    parent,
    task: "task-a",
    asked: "",
    slot: null,
    words: [],
    needHash: "",
    files: 0,
    labels: [],
  };
  const turn2: PodaDelegationRecord = {
    ...turn1,
    at: "2026-12-30T10:10:00.000Z",
    parent: "poda-terminal:secret-screen:2",
  };
  const work2 = write("work-2", { parent: "poda-terminal:secret-screen:2", startedAt: "2026-12-30T10:11:00.000Z", changed: ["src/b.ts"] });
  const measure = measureReserveShadow([turn1, work, turn2, work2]);
  assert.equal(measure.policies.current.costKnownUsd, 0.5);
  assert.equal(measure.policies.current.costUnknownRuns, 1);
  assert.equal(measure.policies.current.tokensKnown, 110 + 120, "accounting work tokens plus the plain token pair");
  assert.equal(measure.longMissionTurns, 2, "both turns share one multi-turn task: split as long mission");
  assert.equal(measure.normalTurns, 0);
  assert.equal(measure.longMission.current.turns, 2);
  assert.equal(measure.normal.current.turns, 0);
  const text = JSON.stringify(measure);
  for (const secret of ["secret-screen", "IDU-secret-id", "private-auth", "task-a", "opencode"]) assert.ok(!text.includes(secret), `no ${secret} in the aggregate result`);
});

test("863 shadow: option off keeps idu_do byte-identical and writes no annotation; option on writes one minimal passive note", async () => {
  const agents: PodaAgentInfo[] = [{ slot: "explore-1", harness: "opencode", model: "m", effort: null, role: "Exploración", canWrite: false }];
  const records: PodaDelegationRecord[] = [];
  const options = (extra: Partial<DelegateToolOptions> = {}): DelegateToolOptions => ({
    port: {
      list: () => agents,
      send: (): PodaAgentCall => ({ cancel: () => {}, done: new Promise<PodaAgentReply>(() => {}) }),
    } satisfies PodaAgentPort,
    workingDir: "C:/proyecto",
    clean: false,
    parent: "poda-terminal:t:1",
    started: { count: 12 },
    active: new Set(),
    runs: new Map(),
    busy: new Map(),
    answered: new Map(),
    closed: { value: false },
    writing: { count: 0 },
    ledger: { record: (entry) => void records.push(entry) },
    ...extra,
  });
  const off = await callDelegateTool({ action: "start", need: "arregla el login con clave hunter22", agent: "explore-1" }, options({ reserveShadow: false }));
  assert.equal(records.length, 0, "off: nothing new is written");
  assert.equal(off.isError, true);
  assert.equal(off.content[0]!.text, "This turn already started 12 delegations. Answer with what you have.");
  const absent = await callDelegateTool({ action: "start", need: "arregla el login con clave hunter22", agent: "explore-1" }, options());
  assert.deepEqual(absent, off, "absent and explicit off give the same bytes and change nothing");
  assert.equal(records.length, 0);
  const on = await callDelegateTool({ action: "start", need: "arregla el login con clave hunter22", agent: "explore-1" }, options({ reserveShadow: true }));
  assert.deepEqual(on, off, "the answer is byte-identical with the option on too");
  assert.equal(records.length, 1);
  const note = records[0]!;
  assert.equal(note.kind, "held");
  assert.equal(note.limitHit, "per_turn");
  assert.equal(note.wrote, false);
  assert.deepEqual(note.words, []);
  assert.equal(note.needHash, "");
  assert.equal(note.runId, undefined);
  const text = JSON.stringify(note);
  for (const forbidden of ["hunter22", "login", "C:/proyecto", "runId"]) assert.ok(!text.includes(forbidden), `annotation has no ${forbidden}`);
});
