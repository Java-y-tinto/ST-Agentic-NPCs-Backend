// Routes for the NPC engine, to keep index.ts clean


import { json, Router } from "express";
import { initialize_world_file_tree, create_npc_files, update_npc_files } from "../modules/init_file_tree";
import { NpcError } from "../classes/NpcError";
import { UpdateNpcParams } from "../interfaces/UpdateNpcParams";
import { create_location, list_locations, list_npcs } from "../modules/NPC_CRUD";
import { WorldLocation } from "../interfaces/WorldLocation";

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
    
})