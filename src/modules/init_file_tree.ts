import {createIfNotExists} from "./util/fs_util"
import path from "path"
import { mkdir } from "fs/promises"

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