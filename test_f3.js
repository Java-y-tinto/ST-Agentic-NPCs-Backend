// Self-check for the /observe dedupe and F3 (game time, agenda/plan, catch-up).
// Run: node_modules/.bin/tsc && node test_f3.js
const assert = require('assert');
const { mkdtempSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { readFile } = require('fs/promises');

const gt = require('./out/src/modules/util/game_time');
const { observe_exchange } = require('./out/src/modules/observe_exchange');
const { initialize_world_file_tree, create_npc_files } = require('./out/src/modules/init_file_tree');
const { parseGoals, update_agenda, read_agenda } = require('./out/src/modules/agenda');
const { check_catch_up } = require('./out/src/modules/catch_up');
const { next_job, complete_job } = require('./out/src/modules/job_queue');

const readJson = async (p) => JSON.parse(await readFile(p, 'utf-8'));

(async () => {
    // --- game time helpers
    assert.equal(gt.gtToMinutes('d1 00:00'), 0);
    assert.equal(gt.minutesToGt(gt.gtToMinutes('d3 14:05')), 'd3 14:05');
    assert.equal(gt.parseAdvance('2d 3h 45m'), 2 * 1440 + 3 * 60 + 45);
    assert.equal(gt.parseAdvance('junk'), null);
    assert.equal(gt.parseAdvance(90), 90);

    const root = mkdtempSync(join(tmpdir(), 'npc-f3-'));
    const mira = join(root, 'npc-engine', 'worlds', 'w', 'agents', 'mira');
    await initialize_world_file_tree('w', root);
    await create_npc_files({
        rootDirectory: root, worldId: 'w', id: 'mira', name: 'Mira',
        coreTraits: 'proud smith', backstory: '', tier: 'secondary', triggers: [], location: null,
    });
    assert.deepEqual(parseGoals(await read_agenda(root, 'w', 'mira')), []); // seeded template, no goals

    // goal list formats: bullets, checkboxes, numbered — completed [x] excluded in all of them
    assert.deepEqual(
        parseGoals('## Goals\n1. Approve the run.   [recurring]\n2) Stay unknown.\n- [ ] find the seal\n* buy coal\n3. [x] done thing\n'),
        ['Approve the run.   [recurring]', 'Stay unknown.', 'find the seal', 'buy coal'],
    );

    // --- dedupe: an exact re-observe is dropped; a swipe (new bot msg) is not
    assert.ok(await observe_exchange(root, 'w', ['mira'], 'hello', 'hi there'));
    assert.equal(await observe_exchange(root, 'w', ['mira'], 'hello', 'hi there'), null);
    assert.ok(await observe_exchange(root, 'w', ['mira'], 'hello', 'hey you'));
    // clock ticked once per distinct player message, not per swipe
    assert.equal(await gt.read_world_time(root, 'w'), 'd1 08:05');

    // --- swipe supersession: memories of the discarded reply are purged, scoring retired
    let job = await next_job(root, 'w'); // the "hey you" perception job (the first was superseded)
    assert.equal(job.type, 'perception');
    assert.equal(job.payload.botMessage, 'hey you');
    await complete_job(root, 'w', job.id, true, { results: [{ npcId: 'mira', perceived: true }] });
    let memTexts = (await readFile(join(mira, 'memories.jsonl'), 'utf-8')).split('\n').filter(l => l.trim()).map(l => JSON.parse(l).text);
    assert.ok(memTexts.some(t => t.includes('hey you')), 'kept reply remembered');

    assert.ok(await observe_exchange(root, 'w', ['mira'], 'hello', 'third version')); // swipe again
    memTexts = (await readFile(join(mira, 'memories.jsonl'), 'utf-8')).split('\n').filter(l => l.trim()).map(l => JSON.parse(l).text);
    assert.ok(!memTexts.some(t => t.includes('hey you')), 'superseded reply purged');
    assert.ok(!memTexts.some(t => t.includes('hello')), 'superseded player line purged');
    job = await next_job(root, 'w'); // scoring for the purged memories must be gone; next is the new perception
    assert.equal(job.type, 'perception');
    assert.equal(job.payload.botMessage, 'third version');
    await complete_job(root, 'w', job.id, true, { results: [{ npcId: 'mira', perceived: false }] }); // no memories this time
    assert.equal(await gt.read_world_time(root, 'w'), 'd1 08:05'); // swipes still don't tick the clock

    // --- goals edit -> priority observation + plan job
    await update_agenda(root, 'w', 'mira', '# Agenda — Mira\n\n## Goals\n- [ ] find the stolen seal\n- [x] finish the plough\n\n## Current plan\n');
    let planJob = null;
    while ((job = await next_job(root, 'w'))) {
        if (job.type === 'plan') { planJob = job; break; }
        await complete_job(root, 'w', job.id, false, undefined, 'skipped by test'); // burn leftovers
    }
    assert.ok(planJob, 'goals edit should enqueue a plan job');
    assert.deepEqual(planJob.payload.goals, ['find the stolen seal']);

    await complete_job(root, 'w', planJob.id, true, { steps: ['forge the hinge', 'buy coal at the market', 'talk to the innkeeper'] });
    assert.ok((await read_agenda(root, 'w', 'mira')).includes('- buy coal at the market'), 'plan rendered into agenda.md');
    let state = await readJson(join(mira, 'state.json'));
    assert.equal(state.plan.current_step, 0);
    assert.equal(state.plan.steps.length, 3);

    // --- +9h => 2 steps overdue (4h each) => exactly one catch-up job on retrieval touch
    await gt.advance_world_time(root, 'w', 9 * 60);
    await check_catch_up(root, 'w', ['mira']);
    await check_catch_up(root, 'w', ['mira']); // must not enqueue a duplicate
    const cu = await next_job(root, 'w');
    assert.equal(cu.type, 'catchup'); // top priority beats everything pending
    assert.deepEqual(cu.payload.steps, ['forge the hinge', 'buy coal at the market']);
    assert.equal(cu.payload.advanceTo, 2);

    await complete_job(root, 'w', cu.id, true, {
        observations: ['I forged the hinge before noon.', 'The market had no coal left.'],
        activity: 'walking to the inn',
    });
    state = await readJson(join(mira, 'state.json'));
    assert.equal(state.plan.current_step, 2);
    assert.equal(state.activity, 'walking to the inn');
    const memories = (await readFile(join(mira, 'memories.jsonl'), 'utf-8')).split('\n').filter(l => l.trim()).map(JSON.parse);
    assert.ok(memories.some(m => m.text === 'The market had no coal left.'));
    assert.ok(memories.some(m => m.type === 'plan'));

    const leftover = await next_job(root, 'w');
    assert.ok(!leftover || leftover.type !== 'catchup', 'catch-up must not duplicate');

    console.log('F3 self-check passed');
})().catch(err => { console.error(err); process.exit(1); });
