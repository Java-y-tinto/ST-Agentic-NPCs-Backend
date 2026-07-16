import { Router } from 'express';
import { Chalk } from 'chalk';
import { json } from 'express';
import { npcRouter } from './routes/npc-engine';


interface PluginInfo {
    id: string;
    name: string;
    description: string;
}

interface Plugin {
    init: (router: Router) => Promise<void>;
    exit: () => Promise<void>;
    info: PluginInfo;
}

const chalk = new Chalk();
const MODULE_NAME = '[Agentic-NPC-BACKEND]';

/**
 * Initialize the plugin.
 * @param router Express Router
 */
export async function init(router: Router): Promise<void> {
    router.use(json())
    // Used to check if the server plugin is running
    router.post('/probe', (_req, res) => {
        return res.sendStatus(204);
    });
    // Use body-parser to parse the request body
    router.post('/ping', async (req, res) => {
        try {
            const { message } = req.body;
            return res.json({ message: `Pong! ${req.user!.directories.root}` });
        } catch (error) {
            console.error(chalk.red(MODULE_NAME), 'Request failed', error);
            return res.status(500).send('Internal Server Error');
        }
    });

    console.log(chalk.green(MODULE_NAME), 'Plugin loaded!');

    // couple the NPC route module
    router.use("/npc-engine",npcRouter)
}

export async function exit(): Promise<void> {
    console.log(chalk.yellow(MODULE_NAME), 'Plugin exited');
}

export const info: PluginInfo = {
    id: 'anpc',
    name: 'NPC Engine - BACKEND.',
    description: 'Backend plugin of the Agentic NPC engine.',
};

const plugin: Plugin = {
    init,
    exit,
    info,
};

export default plugin;
