// Reflection (§5): when an NPC's importance accumulator crosses its tier threshold, two chained
// LLM jobs distill recent memories into insights. Phase 'questions' asks for the salient
// high-level questions; its applier retrieves each question's top-k memories and enqueues a
// 'synthesis' job per question, whose applier writes a type:'reflection' record with cites.
// Reflections re-enter retrieval like any memory, so reflections-over-reflections emerge free.
import { join } from 'path';
import { readFile, writeFile, appendFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { agentDir, assertSlugs } from './util/slug_utils';
import { withFileLock } from './util/fs_util';
import { enqueue_job, register_applier, Job } from './job_queue';
import { top_k_memories, recent_memories } from './retrieval/aggregate_npc_context';

export interface ReflectionQuestionsPayload {
    npcId: string;
    npcName: string;
    phase: 'questions';
    memories: { id: string; text: string }[];   // recent stream slice, oldest first
}

export interface ReflectionSynthesisPayload {
    npcId: string;
    npcName: string;
    phase: 'synthesis';
    question: string;
    memories: { id: string; text: string }[];   // top-k retrieved against the question
}

// Expected executor results (parsed from labeled text — no jsonSchema for reflection, §6.5):
//   questions: { questions: string[] }                              — 1..5 non-empty questions
//   synthesis: { insight: string, cites: string[], importance: n }  — cites ⊆ payload memory ids
const REFLECTION_PRIORITY = 1;  // below perception/scoring: reflect on scored memories, not ahead of them
const THRESHOLDS: Record<string, number> = { major: 100, secondary: 150 }; // minor never reflects
const RECENT_N = 25;            // stream slice handed to the questions phase
const SYNTHESIS_K = 12;         // top-k per question, same K as foreground retrieval
const MAX_QUESTIONS = 5;

// Add freshly written importance to the NPC's accumulator; on crossing the tier threshold, reset
// it and enqueue the questions phase. Serialized on state.json against concurrent PATCHes.
// ponytail: the accumulator counts provisional importances only — fine-scoring deltas don't adjust
// it retroactively. Thresholds are coarse (100/150); precision doesn't buy anything here.
export async function bump_accumulator(
    rootDirectory: string,
    worldId: string,
    npcId: string,
    npcName: string,
    tier: string,
    delta: number,
): Promise<Job | null> {
    assertSlugs(worldId, npcId);
    const statePath = join(agentDir(rootDirectory, worldId, npcId), 'state.json');

    const crossed = await withFileLock(statePath, async () => {
        const state = JSON.parse(await readFile(statePath, 'utf-8'));
        state.accumulator = (Number(state.accumulator) || 0) + delta;
        const threshold = THRESHOLDS[tier];
        const fire = threshold != null && state.accumulator >= threshold;
        if (fire) state.accumulator = 0; // reset now so a pending reflection can't double-fire
        await writeFile(statePath, JSON.stringify(state, null, 2));
        return fire;
    });
    if (!crossed) return null;

    const memories = await recent_memories(rootDirectory, worldId, npcId, RECENT_N);
    if (memories.length === 0) return null;
    const payload: ReflectionQuestionsPayload = { npcId, npcName, phase: 'questions', memories };
    console.log(`[NPC ENGINE BACKEND] Reflection triggered for NPC ${npcId} (${worldId})`);
    return enqueue_job(rootDirectory, worldId, 'reflection', payload, REFLECTION_PRIORITY);
}

async function apply_questions(rootDirectory: string, worldId: string, job: Job): Promise<void> {
    const { npcId, npcName } = job.payload as ReflectionQuestionsPayload;
    const questions = (job.result as any)?.questions;
    if (!Array.isArray(questions) || questions.length === 0 || questions.length > MAX_QUESTIONS)
        throw new Error(`reflection result needs 1-${MAX_QUESTIONS} questions[]`);
    if (questions.some(q => typeof q !== 'string' || !q.trim())) throw new Error('malformed reflection question');

    for (const question of questions) {
        const memories = await top_k_memories(rootDirectory, worldId, npcId, question, SYNTHESIS_K);
        if (memories.length === 0) continue;
        const payload: ReflectionSynthesisPayload = {
            npcId, npcName,
            phase: 'synthesis',
            question,
            memories: memories.map(m => ({ id: m.id, text: m.text })),
        };
        await enqueue_job(rootDirectory, worldId, 'reflection', payload, REFLECTION_PRIORITY);
    }
}

async function apply_synthesis(rootDirectory: string, worldId: string, job: Job): Promise<void> {
    const { npcId, memories } = job.payload as ReflectionSynthesisPayload;
    const { insight, cites, importance } = (job.result as any) ?? {};
    if (typeof insight !== 'string' || !insight.trim()) throw new Error('synthesis result missing insight');
    if (!Array.isArray(cites)) throw new Error('synthesis result missing cites[]');
    const known = new Set(memories.map(m => m.id));
    if (cites.some(c => typeof c !== 'string' || !known.has(c))) throw new Error('synthesis cites unknown memory id');
    if (!Number.isInteger(importance) || importance < 1 || importance > 10) throw new Error('importance must be an integer 1-10');

    let timeGt = 'd1 08:00';
    try {
        timeGt = JSON.parse(await readFile(join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json'), 'utf-8')).time_gt ?? timeGt;
    } catch { /* keep default */ }

    const wt = Math.floor(Date.now() / 1000);
    const record = {
        id: `m-${randomUUID()}`,
        type: 'reflection',
        gt: timeGt,
        wt,
        text: insight.trim(),
        importance,
        cites,
        last_access: wt,
    };

    const dir = agentDir(rootDirectory, worldId, npcId);
    const memPath = join(dir, 'memories.jsonl');
    await withFileLock(memPath, () => appendFile(memPath, '\n' + JSON.stringify(record) + '\n'));

    const statePath = join(dir, 'state.json');
    await withFileLock(statePath, async () => {
        const state = JSON.parse(await readFile(statePath, 'utf-8'));
        state.last_reflection = timeGt;
        await writeFile(statePath, JSON.stringify(state, null, 2));
    });
    console.log(`[NPC ENGINE BACKEND] Reflection written for NPC ${npcId} (${worldId}): "${record.text.slice(0, 60)}"`);
}

register_applier('reflection', (root, worldId, job) =>
    (job.payload as { phase: string }).phase === 'synthesis'
        ? apply_synthesis(root, worldId, job)
        : apply_questions(root, worldId, job));
