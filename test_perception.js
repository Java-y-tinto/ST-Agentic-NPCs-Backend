// Self-check for distilled perception memories.
// Run: node_modules/.bin/tsc && node test_perception.js
const assert = require('assert');
const { mkdtempSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { readFile } = require('fs/promises');

const { observe_exchange } = require('./out/src/modules/observe_exchange');
const { initialize_world_file_tree, create_npc_files } = require('./out/src/modules/init_file_tree');
const { next_job, complete_job } = require('./out/src/modules/job_queue');

const memories = async (dir) =>
    (await readFile(join(dir, 'memories.jsonl'), 'utf-8')).split('\n').filter(l => l.trim()).map(JSON.parse);

(async () => {
    const root = mkdtempSync(join(tmpdir(), 'npc-perc-'));
    const dir = join(root, 'npc-engine', 'worlds', 'w', 'agents', 'varik');
    await initialize_world_file_tree('w', root);
    await create_npc_files({
        rootDirectory: root, worldId: 'w', id: 'varik', name: 'Varik',
        coreTraits: 'gruff smith', backstory: '', tier: 'secondary', triggers: [], location: null,
    });

    // The payload carries the traits the executor writes the distillation in
    const job = await observe_exchange(root, 'w', ['varik'], 'Any word on the caravan?', 'The smith grunts.');
    assert.equal(job.payload.npcs[0].coreTraits, 'gruff smith');

    // Distilled observations are stored instead of the transcript
    await next_job(root, 'w');
    await complete_job(root, 'w', job.id, true, {
        results: [{ npcId: 'varik', perceived: true, observations: ['Caravan talk again — third time this week.', '  ', 'I kept my answer short.'] }],
    });
    let mem = await memories(dir);
    assert.deepEqual(mem.map(m => m.text), ['Caravan talk again — third time this week.', 'I kept my answer short.']);
    assert.ok(mem.every(m => m.type === 'observation' && m.importance === 5 && m.exchange && m.gt && m.last_access));

    // A swipe purges the previous distillation; no observations -> verbatim fallback
    const job2 = await observe_exchange(root, 'w', ['varik'], 'Any word on the caravan?', 'The smith shrugs instead.');
    await next_job(root, 'w');
    await complete_job(root, 'w', job2.id, true, { results: [{ npcId: 'varik', perceived: true }] });
    mem = await memories(dir);
    assert.deepEqual(mem.map(m => m.text), [
        'The player said/did: "Any word on the caravan?"',
        'What happened around me: "The smith shrugs instead."',
    ]);

    // Not perceived -> nothing written; malformed observations reject the whole job
    const job3 = await observe_exchange(root, 'w', ['varik'], 'Talking about Varik elsewhere.', 'Nods.');
    await next_job(root, 'w');
    await complete_job(root, 'w', job3.id, true, { results: [{ npcId: 'varik', perceived: false, observations: ['ignored'] }] });
    assert.equal((await memories(dir)).length, mem.length);

    const job4 = await observe_exchange(root, 'w', ['varik'], 'Another line.', 'Reply.');
    await next_job(root, 'w');
    const rejected = await complete_job(root, 'w', job4.id, true, { results: [{ npcId: 'varik', perceived: true, observations: 'not an array' }] });
    assert.equal(rejected.status, 'pending'); // applier threw -> re-queued, nothing written
    assert.equal((await memories(dir)).length, mem.length);

    console.log('perception distillation self-check OK');
})();
