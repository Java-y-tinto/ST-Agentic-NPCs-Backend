// Routes for the NPC engine, to keep index.ts clean


import { json, Router } from "express";
import { initialize_world_file_tree, create_npc_files, update_npc_files } from "../modules/init_file_tree";
import { NpcError } from "../classes/NpcError";
import { UpdateNpcParams } from "../interfaces/UpdateNpcParams";
import { create_location, delete_location, list_locations, list_npcs } from "../modules/NPC_CRUD";
import { WorldLocation } from "../interfaces/WorldLocation";
import { aggregate_npc_context } from "../modules/retrieval/aggregate_npc_context";
import { observe_exchange } from "../modules/observe_exchange";
import { next_job, complete_job } from "../modules/job_queue";
import { parseAdvance, advance_world_time, read_world_time } from "../modules/util/game_time";
import { read_agenda, update_agenda } from "../modules/agenda";
import { check_catch_up } from "../modules/catch_up";

export const npcRouter = Router(); // Sub-router for the npc engine
npcRouter.use(json())

npcRouter.get('/ping', (req,res) =>{ // Health check route
    res.json({status: 'ok', message: 'NPC module running'});
})
// Initialize the current chat's npcs. Load the existing ones or create a new directory tree if there are none
npcRouter.post("/init", async (req,res) =>{
    console.log("[NPC ENGINE BACKEND]", req.user)
    if (req.user == null || req.user.directories.root == null) return res.json({status:'ERROR', message: "couldn't find user root directory"})
    const userRootDirectory = req.user.directories.root
    if (req.body?.worldId == null) return res.status(400).json({error: "Missing fields: worldId"})
try {
    console.log("[NPC ENGINE BACKEND] Request received, creating world folder structure")
    await initialize_world_file_tree(req.body.worldId, userRootDirectory);
    res.json({status:'ok'})
} catch(error) {
    if (error instanceof NpcError) return res.status(400).json({error: error.message})
    console.error(`[NPC ENGINE BACKEND] Error en scaffolding del mundo ${req.body.worldId}: ${error}`)
    res.status(500).json({error: "Error while creating world structure"})
}
})

// Create an NPC agent. Optional fields: name, backstory, triggers, stats, location
npcRouter.post("/agents", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    const missing = ['worldId', 'id', 'tier', 'coreTraits'].filter(f => req.body?.[f] == null);
    if (missing.length) return res.status(400).json({error: `Missing fields: ${missing.join(', ')}`});
    const {worldId, id, name, tier, coreTraits, backstory, triggers, location, stats} = req.body;
    try {
        await create_npc_files({
            rootDirectory: req.user.directories.root,
            worldId,
            id,
            name,
            coreTraits,
            backstory,
            tier,
            triggers: triggers ?? [],
            location: location ?? null,
            stats,
        })
        res.json({status: 'ok'});
    } catch (error: any) {
        if (error instanceof NpcError) return res.status(400).json({error: error.message})
        if (error?.code === 'EEXIST') return res.status(409).json({error: `NPC ${id} already exists in world ${worldId}`})
        console.error(`[NPC ENGINE BACKEND] Error creating NPC ${id}: ${error}`)
        res.status(500).json({error: "Error while creating NPC files"})
    }
})

// Edit an NPC. Only the fields present in the body are overwritten; stats merge per-key.
npcRouter.patch("/agents", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    const missing = ['worldId', 'id'].filter(f => req.body?.[f] == null);
    if (missing.length) return res.status(400).json({error: `Missing fields: ${missing.join(', ')}`});
    const {worldId, id} = req.body;
    try {
        await update_npc_files(req.user.directories.root, worldId, id, req.body as UpdateNpcParams)
        res.json({status: 'ok'});
    } catch (error: any) {
        if (error instanceof NpcError) return res.status(400).json({error: error.message})
        if (error?.code === 'ENOENT') return res.status(404).json({error: `NPC ${id} not found in world ${worldId}`})
        console.error(`[NPC ENGINE BACKEND] Error updating NPC ${id}: ${error}`)
        res.status(500).json({error: "Error while updating NPC files"})
    }
})

// Retrieve NPC information to hydrate the frontend

npcRouter.get("/agents", async (req, res) => {
        try {
            const worldId = String(req.query.world ?? '');
            const npcs = await list_npcs(req.user!.directories.root, worldId);
            res.json(npcs)
        } catch (err: any) {
            if (err.code === 'INVALID_ID') return res.status(400).json({ error: 'requested world id was invalid'});
            console.error('[NPC ENGINE BACKEND]', err);
            res.status(500).json({error: 'Failed to list NPCs'})
        }
})


// Retrieve the locations of a world

npcRouter.get('/worlds/:worldId/locations', async (req, res) => {
  try {
    const locations = await list_locations(req.user!.directories.root, req.params.worldId);
    console.log(`[NPC ENGINE BACKEND] Listing ${locations.length} locations for world ${req.params.worldId}`)
    res.json(locations)
  }  catch (err: any) {
        if (err.code === 'INVALID_ID') return res.status(400).json({ error: 'Invalid world id' });
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({ error: 'Failed to list locations' });
  }
})

// Create a world location

npcRouter.post("/worlds/:worldId/locations", async (req, res) => {
    try {
        await create_location(req.user!.directories.root, req.params.worldId, (req.body as WorldLocation))
        res.status(200).send({status: 'ok', message: 'location created successfully'})
    } catch (err: any) {
        if (err.code === 'CONFLICT') {
            return res.status(409).json({error: err.message})
        }
        console.error(`[NPC ENGINE BACKEND] ERROR OCCURRED WHILE CREATING LOCATION ${err}`)
        res.status(500)
    }
})


// Delete a location
npcRouter.delete("/worlds/:worldId/locations", async (req, res) => {
    try {
        if (!req.body.id) return res.status(400)
        await delete_location(req.user!.directories.root, req.params.worldId, req.body.id);
        res.status(200).send({status: 'ok', message: 'location deleted successfully'})
    } catch (err: any) {
        return res.status(500)
    }
    
})


// Receive the text from the interceptor and aggregate, per triggered NPC, its top-k relevant memories + state
npcRouter.post("/retrieve", async (req, res) =>{
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    const { worldId, npcIds, query } = req.body ?? {};
    if (typeof worldId !== 'string' || !Array.isArray(npcIds) || typeof query !== 'string')
        return res.status(400).json({error: "Missing fields: worldId, npcIds, query"});
    try {
        const results = await aggregate_npc_context(req.user.directories.root, worldId, npcIds, query);
        // Lazy catch-up (§6.2): being retrieved is "this NPC became relevant" — resolve overdue
        // plan steps off the critical path, never blocking the player's generation.
        check_catch_up(req.user.directories.root, worldId, npcIds).catch(err => console.error('[NPC ENGINE BACKEND]', err));
        // Memories are the NPC agent's private context — ST's main LLM only sees observable presence,
        // otherwise it hallucinates the NPC's memories as things the player knows.
        res.json({results: results.map(({memories, ...presence}) => presence)});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to retrieve NPC context'});
    }
})

// Turn a finished exchange into a perception job: the client executor will judge which triggered
// NPCs perceived it, and the job applier writes their observations. Returns {job: null} if no
// npcId resolves to a real agent.
npcRouter.post("/observe", async (req, res) =>{
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    const { worldId, npcIds, userMessage, botMessage } = req.body ?? {};
    if (typeof worldId !== 'string' || !Array.isArray(npcIds) || typeof userMessage !== 'string')
        return res.status(400).json({error: "Missing fields: worldId, npcIds, userMessage"});
    try {
        const job = await observe_exchange(req.user.directories.root, worldId, npcIds, userMessage, botMessage ?? '');
        res.json({job});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to record observations'});
    }
})

// Read the world clock. Runs on every generation of a managed chat (the extension puts the time
// in the main LLM's context), so it never touches the queue or the file tree beyond one read.
npcRouter.get("/worlds/:worldId/time", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    try {
        // An unscaffolded world reads as the default gt rather than 404 — a clock is never "missing".
        res.json({time_gt: await read_world_time(req.user.directories.root, req.params.worldId)});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to read world time'});
    }
})

// Advance the world clock: {amount: "2d 3h 45m" | minutes}. Catch-up stays lazy — overdue NPCs
// resolve when the player next touches them via /retrieve.
npcRouter.post("/worlds/:worldId/advance", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    const minutes = parseAdvance(req.body?.amount);
    if (minutes == null) return res.status(400).json({error: 'amount must be positive minutes or a "2d 3h 45m" string'});
    try {
        const time_gt = await advance_world_time(req.user.directories.root, req.params.worldId, minutes);
        res.json({time_gt});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        if (err?.code === 'ENOENT') return res.status(404).json({error: `World ${req.params.worldId} not initialized`});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to advance time'});
    }
})

// Agenda: GET returns the raw markdown; PUT saves a player edit (goal changes trigger replanning)
npcRouter.get("/worlds/:worldId/agents/:npcId/agenda", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    try {
        const content = await read_agenda(req.user.directories.root, req.params.worldId, req.params.npcId);
        res.json({content});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        if (err?.code === 'ENOENT') return res.status(404).json({error: `NPC ${req.params.npcId} not found in world ${req.params.worldId}`});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to read agenda'});
    }
})

npcRouter.put("/worlds/:worldId/agents/:npcId/agenda", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    if (typeof req.body?.content !== 'string') return res.status(400).json({error: "Missing fields: content"});
    try {
        await update_agenda(req.user.directories.root, req.params.worldId, req.params.npcId, req.body.content);
        res.json({status: 'ok'});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        if (err?.code === 'ENOENT') return res.status(404).json({error: `NPC ${req.params.npcId} not found in world ${req.params.worldId}`});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to update agenda'});
    }
})

// Lease the next pending job for the client executor. Returns {job: null} when the queue is drained.
npcRouter.get("/worlds/:worldId/jobs/next", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    try {
        const job = await next_job(req.user.directories.root, req.params.worldId);
        res.json({job});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to lease job'});
    }
})

// Receive a job result from the client executor. ok:false re-queues until the attempt cap.
npcRouter.post("/worlds/:worldId/jobs/:id/result", async (req, res) => {
    if (req.user?.directories.root == null) return res.status(500).json({error: "couldn't find user root directory"})
    const { ok, result, error } = req.body ?? {};
    if (typeof ok !== 'boolean') return res.status(400).json({error: "Missing fields: ok"});
    try {
        const job = await complete_job(req.user.directories.root, req.params.worldId, req.params.id, ok, result, error);
        if (!job) return res.status(404).json({error: 'Unknown or already finished job'});
        res.json({job});
    } catch (err: any) {
        if (err instanceof NpcError) return res.status(400).json({error: err.message});
        console.error('[NPC ENGINE BACKEND]', err);
        res.status(500).json({error: 'Failed to apply job result'});
    }
})