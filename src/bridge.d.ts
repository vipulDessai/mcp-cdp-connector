export interface SanitizeOptions {
    maxDepth?: number;
    maxArray?: number;
    maxKeys?: number;
}

export interface LiveSnapshotOptions extends SanitizeOptions {
    only?: string[];
}

export interface SpecialValueSerializer {
    test: (value: unknown) => boolean;
    serialize: (value: unknown) => unknown;
}

export interface LiveBridgeApi {
    __liveBridge: true;
    sanitize: (value: unknown, options?: SanitizeOptions) => unknown;
    eval: (expression: string) => unknown;
    snapshot: (options?: LiveSnapshotOptions) => Record<string, unknown>;
    stats: () => unknown;
    freeze?: () => void;
    unfreeze?: () => void;
    [key: string]: unknown;
}

export interface InstallLiveBridgeOptions {
    globalName?: string;
    gameGlobal?: string | null | false;
    sections?: Record<string, () => unknown>;
    snapshotBase?: () => Record<string, unknown>;
    evalScope?: () => Record<string, unknown>;
    sanitize?: (value: unknown, options: SanitizeOptions) => unknown;
    specialValues?: SpecialValueSerializer[];
    sanitizeDefaults?: SanitizeOptions;
    freeze?: () => void;
    unfreeze?: () => void;
    stats?: () => unknown;
    extras?: Record<string, unknown>;
}

export declare const DEFAULT_SANITIZE_OPTIONS: Readonly<
    Required<SanitizeOptions>
>;

export declare function sanitizeLiveValue(
    value: unknown,
    options?: SanitizeOptions,
    specialValues?: SpecialValueSerializer[],
): unknown;

export declare function installLiveBridge(
    options?: InstallLiveBridgeOptions,
): LiveBridgeApi;
