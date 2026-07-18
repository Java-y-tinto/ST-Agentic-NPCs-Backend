import { NpcRecord } from "../interfaces/NpcRecord";
import {join} from 'path'
import { assertSlugs } from "./util/slug_utils";
import { readdir, writeFile } from "fs/promises";
import { readFile } from "fs/promises";
import { WorldLocation } from "../interfaces/WorldLocation";
import { open } from "fs/promises";
import { error } from "console";

export async function list_npcs(rootDirectory: string, worldId: string): Promise<NpcRecord[]> {
    assertSlugs(worldId);
    const agentsPath = join(rootDirectory, 'npc-engine', 'worlds', worldId, 'agents');

    let entries;
    try {
        entries = await readdir(agentsPath, { withFileTypes: true });
    } catch (err: any) {
        if (err.code === 'ENOENT') return []; // Recently created world. No agents (yet)
        throw err;
    }

    const npcs = await Promise.all(entries.filter(e => e.isDirectory()).map(async (d) => {
        const dir = join(agentsPath, d.name);
        try {
            const card = JSON.parse(await readFile(join(dir, 'card.json'), 'utf-8'));
            let location: string | null = null;
            let stats: Record<string, unknown> = {};
            try {
                const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf-8'));
                location = state.location ?? null;
                stats = state.stats ?? {};
            } catch { /* this way, an illegible state doesn't break the rest of the list. Location becomes null. */ }

            return {
                id: card.id ?? d.name,
                name: card.immutable?.name ?? d.name,
                tier: card.importance_tier,
                coreTraits: card.immutable?.core_traits ?? '',
                backstory: card.immutable?.backstory ?? '',
                triggers: card.triggers ?? [],
                location,
                stats,
            } as NpcRecord;
        } catch {
            return null; // corrupt or illegible card. Skipped.
        }
    }));

    return npcs.filter((n): n is NpcRecord => n !== null);
}


// Recover the locations inside a world
export async function list_locations(rootDirectory: string, worldId: string): Promise<WorldLocation[]> {
    assertSlugs(worldId);
    const worldPath = join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json');

    try {
        const world = JSON.parse(await readFile(worldPath, 'utf-8'));
        return Array.isArray(world.locations) ? world.locations : [];
    } catch (err: any) {
        if (err.code === 'ENOENT') return []; // World without a json file yet -> empty locations array
        throw err;
    }
}

// Create a location within a world

export async function create_location(rootDirectory:string, worldId: string, location: WorldLocation) {
    assertSlugs(worldId);
    const worldPath = join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json');

        // Read and parse world info
        const world = JSON.parse(await readFile(worldPath, 'utf-8'));
       
        // Check if the submitted world doesn't exist already
        const exists = world.locations.some((loc: WorldLocation) => loc.name === location.name)

        if (exists) {
            console.warn(`[NPC ENGINE BACKEND] LOCATION ${location.name} ALREADY EXISTS IN WORLD ${worldId}`)
            const err = new Error(`Location ${location.name} already exists`);
            (err as any).code = 'CONFLICT';
            throw err;
        }

        world.locations.push(location)
        
        // Write the changes to disk
        const data = JSON.stringify(world, null, 2)
        await writeFile(worldPath, data, 'utf-8')

        // Force the OS to write the buffer in disk.

        const fileHandle = await open(worldPath, 'r+');
        await fileHandle.sync();
        await fileHandle.close()
        

        console.log(`[NPC ENGINE BACKEND] Location ${location.name} added to world ${worldId} successfully`);
}

// Delete a location inside a world
export async function delete_location(rootDirectory: string, worldId: string, locationId: string) {
    assertSlugs(worldId)
    const worldPath = join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json');

    // Read and parse world info
    const world = JSON.parse(await readFile(worldPath, 'utf-8'));
    const exists = world.locations.some((loc: WorldLocation) => loc.id === locationId)

    if (!exists) {
        throw error;
    }

    // Let's just create a new object *without* the input id in it and save that one.
    world.locations = world.locations.filter((loc: WorldLocation) => loc.id !== locationId);

    // Write the changes to disk
    await writeFile(worldPath, JSON.stringify(world, null, 2), 'utf-8')

    console.log(`[NPC ENGINE BACKEND] LOCATION ${locationId} OF WORLD ${worldId} HAS BEEN DELETED`)


}