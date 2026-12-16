export interface ExuluAgent {
    id: string;
    modelName?: string;
    providerName?: string;
    /** @deprecated Hydrated for read compatibility; the underlying DB column is gone. Use model instead */
    provider?: string;
    source: "code" | "database";
    memory?: string;
    /** Memory behaviour (retrieval limit, visibility preselect, guest display). null = defaults. */
    memory_config?: Record<string, unknown> | string | null;
    /** Session optimization override ({ mode: "excluded" } | { mode: "own", measures }). null = follow the instance setting. */
    session_optimization?: Record<string, unknown> | string | null;
    welcomemessage?: string;
    /** Further language versions of the welcome message, keyed by locale. null = none. */
    welcomemessage_translations?: Record<string, string> | string | null;
    defaultagent?: boolean;
    type: "agent";
    name: string;
    image?: string;
    /** FK to models.id — replaces legacy provider + providerapikey columns. */
    model?: string;
    firewall?: {
        enabled: boolean;
        scanners?: {
            promptGuard: boolean;
            codeShield: boolean;
            agentAlignment: boolean;
            hiddenAscii: boolean;
            piiDetection: boolean;
        }
    }
    active?: boolean;
    description?: string;
    instructions?: string;
    feedback?: boolean;
    suggestions_enabled?: boolean;
    sandbox_enabled?: boolean;
    max_tool_steps?: number | null;
    /** Thinking budget of the answer model, forwarded as LiteLLM reasoning_effort; null = provider default. */
    reasoning_effort?: string | null;
    /** Answer language: null/"off", "auto" (the language of the user's message) or a locale such as "en". */
    response_language?: string | null;
    slug?: string;
    tools?: {
        id: string;
        type: string;
        config: {
            name: string;
            variable: string;
            type: "boolean" | "string" | "number" | "variable" | "json";
        }[];
        name: string;
        description: string;
    }[];
    skills?: {
        id: string;
        name: string;
    }[];
    maxContextLength?: number;
    authenticationInformation?: string;
    systemInstructions?: string;
    capabilities?: {
        text: boolean;
        images: imageTypes[];
        files: fileTypes[];
        audio: audioTypes[];
        video: videoTypes[];
    }
    // New RBAC fields
    rights_mode?: 'private' | 'users' | 'roles' | 'public'
    created_by?: string | number;
    RBAC?: {
        type?: string;
        users?: Array<{ id: number; rights: 'read' | 'write' }>;
        roles?: Array<{ id: string; rights: 'read' | 'write' }>;
    };
    createdAt?: string;
    updatedAt?: string;
}

export type imageTypes = '.png' | '.jpg' | '.jpeg' | '.gif' | '.webp';
export type fileTypes = '.pdf' | '.docx' | '.xlsx' | '.xls' | '.csv' | '.pptx' | '.ppt' | '.txt' | '.md' | '.json';
export type audioTypes = '.mp3' | '.wav' | '.m4a' | '.mp4' | '.mpeg';
export type videoTypes = '.mp4' | '.m4a' | '.mp3' | '.mpeg' | '.wav';
export type allFileTypes = imageTypes | fileTypes | audioTypes | videoTypes;