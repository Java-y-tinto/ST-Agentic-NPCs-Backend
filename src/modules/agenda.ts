// Agenda (§2.4, §6.1): agenda.md is the player-facing surface — a "## Goals" section the player
// owns and a "## Current plan" section the engine regenerates. The arc plan itself lives in
// state.json (plan: {steps, current_step, generated_gt}); agenda.md renders it. A goals edit
// becomes a high-importance observation and triggers replanning.
// ponytail: no fs watcher for hand-edits outside the API (§2.4 suggests one) — the panel is the
// only editor today; add the watcher when players actually edit agenda.md with a text editor.
import { join } from 'path';
import { readFile, writeFile } from 'fs/promises';
import { agentDir, assertSlugs } from './util/slug_utils';
import { withFileLock } from './util/fs_util';
import { enqueue_job, register_applier, supersede_jobs, Job } from './job_queue';
import { recent_memories } from './retrieval/aggregate_npc_context';
import { read_world_time } from './util/game_time';
import { append_memories } from './util/memory_util';
import { bump_accumulator } from './reflection';

export interface PlanPayload {
    npcId: string;
    npcName: string;
    coreTraits: string;
    goals: string[];                            // active (unchecked) goals, player-owned
    memories: { id: string; text: string }[];   // recent stream slice, oldest first
    timeGt: string;
}

// Expected executor result: { steps: string[] } — ordered arc-plan steps (§6.1 aims for 3-6).
// Text fallback: one step per line.
const PLAN_PRIORITY = 5;     // same band as perception/scoring
const PLAN_MEMORIES = 15;
const MAX_STEPS = 8;
export const PLAN_TIERS = new Set(['secondary', 'major']); // minor never plans — Tier 0 only (§6.3)

export const agendaTemplate = (name: string): string =>
    `# Agenda — ${name}\n\n## Goals\n\n## Current plan\n`;

// Unchecked goals under "## Goals"; tolerant of hand-edited markdown: "- [ ] x", "- x", "* x",
// and numbered lists ("1. x", "2) x").
export function parseGoals(md: string): string[] {
    const section = /##\s*Goals\b([^]*?)(?=\n##\s|$)/i.exec(md ?? '');
    if (!section) return [];
    const goals: string[] = [];
    for (const line of section[1].split('\n')) {
        const m = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
        if (!m) continue;
        const item = m[1].trim();
        if (/^\[x\]/i.test(item)) continue; // completed goal
        const text = item.replace(/^\[ \]\s*/, '').trim();
        if (text) goals.push(text);
    }
    return goals;
}

// Replace (or append) the engine-owned "## Current plan" section.
export function renderPlanSection(md: string, steps: string[], timeGt: string): string {
    const body = `## Current plan\n_generated ${timeGt}_\n${steps.map(s => `- ${s}`).join('\n')}\n`;
    if (/##\s*Current plan\b/i.test(md)) return md.replace(/##\s*Current plan\b[^]*?(?=\n##\s|$)/i, body);
    return md.trimEnd() + '\n\n' + body;
}

export async function read_agenda(rootDirectory: string, worldId: string, npcId: string): Promise<string> {
    assertSlugs(worldId, npcId);
    return readFile(join(agentDir(rootDirectory, worldId, npcId), 'agenda.md'), 'utf-8'); // ENOENT -> caller's 404
}

// Player saved the agenda. If the active goals changed, that's a shift in priorities: record it
// as a high-importance observation (feeding the reflection accumulator) and replan.
export async function update_agenda(rootDirectory: string, worldId: string, npcId: string, content: string): Promise<void> {
    assertSlugs(worldId, npcId);
    const dir = agentDir(rootDirectory, worldId, npcId);
    const agendaPath = join(dir, 'agenda.md');
    const before = await withFileLock(agendaPath, async () => {
        const old = await readFile(agendaPath, 'utf-8'); // ENOENT -> caller's 404
        await writeFile(agendaPath, content);
        return old;
    });

    const newGoals = parseGoals(content);
    if (JSON.stringify(parseGoals(before)) === JSON.stringify(newGoals)) return;

    const timeGt = await read_world_time(rootDirectory, worldId);
    await append_memories(rootDirectory, worldId, npcId, [{
        type: 'observation',
        text: `My priorities have changed. What matters to me now: ${newGoals.join('; ') || 'nothing in particular'}`,
        importance: 7,
    }], timeGt);

    let card: any = {};
    try { card = JSON.parse(await readFile(join(dir, 'card.json'), 'utf-8')); } catch { /* no card: no reflection, no plan */ }
    await bump_accumulator(rootDirectory, worldId, npcId, card.immutable?.name ?? npcId, card.importance_tier ?? '', 7);
    await enqueue_plan_job(rootDirectory, worldId, npcId);
    console.log(`[NPC ENGINE BACKEND] Agenda goals changed for NPC ${npcId} (${worldId}), replanning`);
}

// Enqueue an arc-plan job. No-op (null) for minor tier, goalless agendas, or unknown NPCs.
// A pending plan job for the same NPC is superseded — only the latest goals get planned.
export async function enqueue_plan_job(rootDirectory: string, worldId: string, npcId: string): Promise<Job | null> {
    assertSlugs(worldId, npcId);
    const dir = agentDir(rootDirectory, worldId, npcId);
    let card: any;
    try { card = JSON.parse(await readFile(join(dir, 'card.json'), 'utf-8')); } catch { return null; }
    if (!PLAN_TIERS.has(card.importance_tier)) return null;

    let goals: string[] = [];
    try { goals = parseGoals(await readFile(join(dir, 'agenda.md'), 'utf-8')); } catch { /* no agenda file */ }
    if (goals.length === 0) return null; // nothing to plan toward

    await supersede_jobs(rootDirectory, worldId, 'plan', j => (j.payload as PlanPayload).npcId === npcId);
    const payload: PlanPayload = {
        npcId,
        npcName: card.immutable?.name ?? npcId,
        coreTraits: card.immutable?.core_traits ?? '',
        goals,
        memories: await recent_memories(rootDirectory, worldId, npcId, PLAN_MEMORIES),
        timeGt: await read_world_time(rootDirectory, worldId),
    };
    return enqueue_job(rootDirectory, worldId, 'plan', payload, PLAN_PRIORITY);
}

// Applier: validate steps, install the plan in state.json, render it into agenda.md, and record
// it in the stream as a type:'plan' memory (§2.3 — plans retrieve like any memory).
async function apply_plan(rootDirectory: string, worldId: string, job: Job): Promise<void> {
    const { npcId } = job.payload as PlanPayload;
    assertSlugs(npcId); // payload could come from a hand-edited queue.jsonl
    const steps = (job.result as any)?.steps;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) throw new Error(`plan result needs 1-${MAX_STEPS} steps[]`);
    if (steps.some(s => typeof s !== 'string' || !s.trim())) throw new Error('malformed plan step');
    const clean = steps.map(s => s.trim());

    const timeGt = await read_world_time(rootDirectory, worldId);
    const dir = agentDir(rootDirectory, worldId, npcId);

    const statePath = join(dir, 'state.json');
    await withFileLock(statePath, async () => {
        const state = JSON.parse(await readFile(statePath, 'utf-8'));
        state.plan = { steps: clean, current_step: 0, generated_gt: timeGt };
        await writeFile(statePath, JSON.stringify(state, null, 2));
    });

    const agendaPath = join(dir, 'agenda.md');
    await withFileLock(agendaPath, async () => {
        let md: string;
        try { md = await readFile(agendaPath, 'utf-8'); } catch { md = agendaTemplate(npcId); }
        await writeFile(agendaPath, renderPlanSection(md, clean, timeGt));
    });

    await append_memories(rootDirectory, worldId, npcId, [{
        type: 'plan',
        text: `My plan: ${clean.join('; ')}`,
        importance: 5,
    }], timeGt);
    console.log(`[NPC ENGINE BACKEND] Plan installed for NPC ${npcId} (${worldId}): ${clean.length} step(s)`);
}

register_applier('plan', apply_plan);
