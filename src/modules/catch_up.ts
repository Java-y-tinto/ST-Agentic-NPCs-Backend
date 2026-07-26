// Lazy catch-up (§6.2): NPCs are never simulated while the player is away. When retrieval touches
// an NPC whose plan has overdue steps, the whole gap resolves in one shot: minor NPCs advance
// mechanically (Tier 0), secondary/major get ONE batched narration job at top priority.
import { join } from 'path';
import { readFile, writeFile } from 'fs/promises';
import { agentDir, assertSlugs } from './util/slug_utils';
import { withFileLock } from './util/fs_util';
import { enqueue_job, register_applier, has_active_job, Job } from './job_queue';
import { gtToMinutes, minutesToGt, read_world_time } from './util/game_time';
import { append_memories } from './util/memory_util';
import { parseGoals, enqueue_plan_job, PLAN_TIERS } from './agenda';
import { bump_accumulator } from './reflection';

export interface CatchUpPayload {
    npcId: string;
    npcName: string;
    coreTraits: string;
    goals: string[];
    fromGt: string;      // where the NPC's story stopped
    toGt: string;        // current world time
    steps: string[];     // the overdue plan steps, in order
    advanceTo: number;   // plan pointer after the batch
}

// Expected executor result: { observations: string[] (1-5, first person, past tense), activity?: string }.
// Text fallback: one observation per line, optional final "activity: …" line.
const CATCHUP_PRIORITY = 10;     // top band (§6.3): the player is waiting on this NPC being current
const CATCHUP_IMPORTANCE = 4;    // background life is mundane by default (§4.1); below the fine-scoring bar
const MAX_OBSERVATIONS = 5;
// ponytail: every plan step costs 4 game hours; make duration per-step metadata if that ever matters
const MINUTES_PER_STEP = 4 * 60;

// Called when NPCs become relevant (POST /retrieve). Per NPC: bootstrap a plan if none exists,
// advance mechanically (minor) or enqueue one catch-up job (secondary/major) if steps are overdue.
export async function check_catch_up(rootDirectory: string, worldId: string, npcIds: string[]): Promise<void> {
    assertSlugs(worldId, ...npcIds);
    const now = await read_world_time(rootDirectory, worldId);
    for (const npcId of npcIds) {
        try {
            await catch_up_npc(rootDirectory, worldId, npcId, now);
        } catch (err) {
            console.error(`[NPC ENGINE BACKEND] catch-up check failed for NPC ${npcId} (${worldId}):`, err);
        }
    }
}

async function catch_up_npc(rootDirectory: string, worldId: string, npcId: string, now: string): Promise<void> {
    const dir = agentDir(rootDirectory, worldId, npcId);
    let card: any;
    try { card = JSON.parse(await readFile(join(dir, 'card.json'), 'utf-8')); } catch { return; } // stale trigger
    let state: any = {};
    try { state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf-8')); } catch { /* treated as no plan */ }
    const tier = card.importance_tier;
    const plan = state.plan;

    if (!Array.isArray(plan?.steps) || plan.steps.length === 0) {
        // No arc plan yet: bootstrap one on first contact (enqueue_plan_job no-ops for minor/goalless)
        if (PLAN_TIERS.has(tier) && !(await has_active_job(rootDirectory, worldId, 'plan', j => (j.payload as { npcId: string }).npcId === npcId)))
            await enqueue_plan_job(rootDirectory, worldId, npcId);
        return;
    }

    const startMin = gtToMinutes(plan.generated_gt);
    const due = Math.min(plan.steps.length, Math.floor((gtToMinutes(now) - startMin) / MINUTES_PER_STEP));
    const currentStep = Number(plan.current_step) || 0;
    const overdue: string[] = plan.steps.slice(currentStep, due);
    if (overdue.length === 0) return;

    if (!PLAN_TIERS.has(tier)) {
        // Tier 0 (§6.3): advance the pointer and leave template observations — no LLM for minor NPCs
        await advance_plan_pointer(rootDirectory, worldId, npcId, due, null);
        await append_memories(rootDirectory, worldId, npcId,
            overdue.map(s => ({ type: 'observation', text: `I did: ${s}`, importance: 2 })), now);
        console.log(`[NPC ENGINE BACKEND] Tier-0 catch-up for NPC ${npcId} (${worldId}): ${overdue.length} step(s)`);
        return;
    }

    if (await has_active_job(rootDirectory, worldId, 'catchup', j => (j.payload as CatchUpPayload).npcId === npcId)) return;
    let goals: string[] = [];
    try { goals = parseGoals(await readFile(join(dir, 'agenda.md'), 'utf-8')); } catch { /* no agenda file */ }
    const payload: CatchUpPayload = {
        npcId,
        npcName: card.immutable?.name ?? npcId,
        coreTraits: card.immutable?.core_traits ?? '',
        goals,
        fromGt: minutesToGt(startMin + currentStep * MINUTES_PER_STEP),
        toGt: now,
        steps: overdue,
        advanceTo: due,
    };
    await enqueue_job(rootDirectory, worldId, 'catchup', payload, CATCHUP_PRIORITY);
    console.log(`[NPC ENGINE BACKEND] Catch-up enqueued for NPC ${npcId} (${worldId}): ${overdue.length} overdue step(s)`);
}

async function advance_plan_pointer(rootDirectory: string, worldId: string, npcId: string, to: number, activity: string | null): Promise<boolean> {
    const statePath = join(agentDir(rootDirectory, worldId, npcId), 'state.json');
    return withFileLock(statePath, async () => {
        const state = JSON.parse(await readFile(statePath, 'utf-8'));
        let exhausted = false;
        if (state.plan) {
            state.plan.current_step = Math.max(Number(state.plan.current_step) || 0, to);
            exhausted = state.plan.current_step >= state.plan.steps.length;
        }
        if (activity) state.activity = activity;
        else if (exhausted) state.activity = null; // plan done, nothing narrated: visibly idle
        await writeFile(statePath, JSON.stringify(state, null, 2));
        return exhausted;
    });
}

// Applier: write the narrated observations, advance the pointer, feed the reflection accumulator,
// and replan when the arc is exhausted.
async function apply_catchup(rootDirectory: string, worldId: string, job: Job): Promise<void> {
    const { npcId, npcName, advanceTo, toGt } = job.payload as CatchUpPayload;
    assertSlugs(npcId); // payload could come from a hand-edited queue.jsonl
    const { observations, activity } = (job.result as any) ?? {};
    if (!Array.isArray(observations) || observations.length < 1 || observations.length > MAX_OBSERVATIONS)
        throw new Error(`catchup result needs 1-${MAX_OBSERVATIONS} observations[]`);
    if (observations.some((o: unknown) => typeof o !== 'string' || !(o as string).trim())) throw new Error('malformed catchup observation');

    const written = await append_memories(rootDirectory, worldId, npcId,
        observations.map((o: string) => ({ type: 'observation', text: o.trim(), importance: CATCHUP_IMPORTANCE })), toGt);

    const exhausted = await advance_plan_pointer(rootDirectory, worldId, npcId, advanceTo,
        typeof activity === 'string' && activity.trim() ? activity.trim() : null);

    let tier = '';
    try { tier = JSON.parse(await readFile(join(agentDir(rootDirectory, worldId, npcId), 'card.json'), 'utf-8')).importance_tier; } catch { /* no card: no reflection */ }
    await bump_accumulator(rootDirectory, worldId, npcId, npcName, tier, written.reduce((sum, r) => sum + r.importance, 0));

    if (exhausted) await enqueue_plan_job(rootDirectory, worldId, npcId); // no-ops if goals are gone
    console.log(`[NPC ENGINE BACKEND] Catch-up applied for NPC ${npcId} (${worldId}): ${written.length} observation(s)`);
}

register_applier('catchup', apply_catchup);
