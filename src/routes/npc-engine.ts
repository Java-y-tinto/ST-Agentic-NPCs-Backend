// Routes for the NPC engine, to keep index.ts clean


import { json, Router } from "express";
import { initialize_world_file_tree } from "../modules/init_file_tree";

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
try {
    console.log("[NPC ENGINE BACKEND] Request received, creating world folder structure")
    initialize_world_file_tree(req.body.worldId, req.user.directories.root);
    res.json({status:'ok'})
} catch(error) {
    console.error(`[NPC ENGINE BACKEND] Error en scaffolding del mundo ${req.body.worldid}: ${error}`)
    res.status(500).json({error: "Error while creating world structure"})
}
})  
