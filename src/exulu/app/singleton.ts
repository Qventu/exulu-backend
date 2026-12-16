// Singleton instance of the ExuluApp class
// that gets set when the ExuluApp.create is
// called.

import type { ExuluApp } from "./index";

let instance: ExuluApp | null = null;

export const exuluApp = {
    get: () => {
        if (!instance) {
            throw new Error("ExuluApp not initialized");
        }
        return instance;
    },
    // Standalone tools can use ExuluContext without booting an application.
    chunksChanged: (contextId: string) => instance?.onChunksChanged?.(contextId),
    set: (app: ExuluApp) => {
        instance = app;
    }
}