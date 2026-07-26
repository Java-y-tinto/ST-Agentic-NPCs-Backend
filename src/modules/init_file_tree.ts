import {createIfNotExists} from "./util/fs_util"
import path, { join } from "path"
import { mkdir, writeFile, readFile } from "fs/promises"
import { CreateNpcParams } from "../interfaces/CreateNpcParams"
import { agentDir, assertSlugs } from "./util/slug_utils"
import { UpdateNpcParams } from "../interfaces/UpdateNpcParams"
import { agendaTemplate } from "./agenda"

export async function initialize_world_file_tree(worldid:string, rootDirectory: string){
    // Create the key folders
    const baseDir = path.join(rootDirectory, 'npc-engine', 'worlds', worldid)   
    const agentPath = path.join(baseDir, 'agents')

    // This creates all the parent folders at once.
    await mkdir(agentPath, {recursive: true})

    // Create an empty world.json
    const worldJsonPath = path.join(baseDir, 'world.json');
    // Initial information of the world.
    const initialWorld = {
        time_gt: "d1 08:00", // All npcs will use this field as their time reference
        locations: [] // this is set by the user in the frontend form
    }

    await createIfNotExists(worldJsonPath, JSON.stringify(initialWorld))

    console.log(`[NPC ENGINE BACKEND] World ${worldid} scaffolding complete.`)

}

export async function create_npc_files(params: CreateNpcParams): Promise<void> {
    const { rootDirectory, worldId, id, name, coreTraits, backstory, tier, triggers, location } = params;
    assertSlugs(worldId, id);
 
    // Read only, general information about the character. Agent never writes
    const cardJson = {
        id,
        immutable: {
            name,
            core_traits: coreTraits,
            backstory,
        },
        importance_tier: tier,
        enabled: true,          // true by default. User can disable it later.
        triggers,
    };
 
    // Engine and agents write here. Seed it with default values.
    const stateJson = {
        location,
        activity: null,
        stats: params.stats ?? {},
        appearance_notes: '',
        relationships: {},      // Here's where the agent registers its relationship with other characters and/or the user
        accumulator: 0,
        last_reflection: null,
    };
 
    const dir = agentDir(rootDirectory, worldId, id);
    await mkdir(dir, { recursive: true }); // ST does not create our folder by default. This makes sure it's created, just in case the initial file creation fails.
 
    await writeFile(path.join(dir, 'card.json'), JSON.stringify(cardJson, null, 2), { flag: 'wx' });
    await writeFile(path.join(dir, 'state.json'), JSON.stringify(stateJson, null, 2));
    await writeFile(path.join(dir, 'memories.jsonl'), ''); // No memories yet. Empty.
    await writeFile(path.join(dir, 'agenda.md'), agendaTemplate(name ?? id)); // Goals empty until the player writes some
 
    console.log(`[NPC ENGINE BACKEND] NPC ${id} created in world ${worldId}.`);
}

/**
 * Partial update. Only change what is sent to the PATCH endpoint
 * Throws ENOENT (from readFile) if the  NPC doesn't exist — caller maps it to a 404.
 * Only writes what's changed. We don't want other changes from the engine or the agent to overlap the update.
 */
export async function update_npc_files(
    rootDirectory: string,
    worldId: string,
    id: string,
    updates: UpdateNpcParams,
): Promise<void> {
    assertSlugs(worldId, id);
    const dir = agentDir(rootDirectory, worldId, id);
    const cardPath = path.join(dir, 'card.json');
    const statePath = path.join(dir, 'state.json');
 
    const card = JSON.parse(await readFile(cardPath, 'utf-8'));
    const state = JSON.parse(await readFile(statePath, 'utf-8'));
 
    let cardDirty = false;
    let stateDirty = false;
 
    if (updates.name !== undefined) { card.immutable.name = updates.name; cardDirty = true; }
    if (updates.coreTraits !== undefined) { card.immutable.core_traits = updates.coreTraits; cardDirty = true; }
    if (updates.backstory !== undefined) { card.immutable.backstory = updates.backstory; cardDirty = true; }
    if (updates.tier !== undefined) { card.importance_tier = updates.tier; cardDirty = true; }
    if (updates.triggers !== undefined) { card.triggers = updates.triggers; cardDirty = true; }
    if (updates.enabled !== undefined) { card.enabled = updates.enabled; cardDirty = true; }
 
    if (updates.location !== undefined) { state.location = updates.location; stateDirty = true; }
    if (updates.activity !== undefined) { state.activity = updates.activity; stateDirty = true; }
    // Shallow merge by key: {stats:{hp:5}}. No key deletions for now.
    if (updates.stats !== undefined) { state.stats = { ...state.stats, ...updates.stats }; stateDirty = true; }
 
    if (cardDirty) await writeFile(cardPath, JSON.stringify(card, null, 2));
    if (stateDirty) await writeFile(statePath, JSON.stringify(state, null, 2));
 
    console.log(`[NPC ENGINE BACKEND] NPC ${id} updated in world ${worldId}.`);
}
 
