// Global that extends the request interface from express to allow to fetch user directories (this is just so the compiler doesn't scream at me. Sillytavern already implements this at runtime)
export {};
declare global {
    namespace Express {
        interface Request {
            user?: {
                profile: {handle: string}; //UserDirectoryList
                directories: {root:string} // Root Directory. This is important. We need to create a directory where the agents (NPCs), tied to a chat via its ID, are able to write and read files
            }
        }
    }
}