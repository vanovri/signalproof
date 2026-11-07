// Zero-dependency ambient declarations for Node.js built-in modules used by SignalProof.
declare var process: {
  env: Record<string, string | undefined>;
  argv: string[];
  execPath: string;
  cwd(): string;
  exit(code?: number): never;
  exitCode?: number;
};

interface Buffer extends Uint8Array {
  readonly byteLength: number;
  readonly length: number;
  toString(encoding?: 'utf8' | 'ascii' | 'hex' | 'base64'): string;
}

declare var Buffer: {
  from(input: string | ArrayBuffer | ArrayLike<number>, encoding?: string): Buffer;
  alloc(size: number, fill?: number | string): Buffer;
  concat(list: ReadonlyArray<Uint8Array>, totalLength?: number): Buffer;
  byteLength(string: string | Uint8Array, encoding?: 'utf8' | 'ascii'): number;
  isBuffer(obj: unknown): obj is Buffer;
};

interface NodeTimeout {
  unref(): this;
  ref(): this;
}

declare function setTimeout(callback: (...args: any[]) => void, ms?: number): NodeTimeout;
declare function clearTimeout(timeoutId: NodeTimeout | number | undefined): void;

declare module 'node:crypto' {
  export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
}

declare module 'node:fs/promises' {
  export function readFile(path: string | URL): Promise<Buffer>;
  export function readFile(path: string | URL, encoding: 'utf8'): Promise<string>;
  export function writeFile(path: string | URL, data: string | Uint8Array): Promise<void>;
}

declare module 'node:path' {
  export const sep: string;
  export function resolve(...paths: string[]): string;
  export function extname(p: string): string;
  export function join(...paths: string[]): string;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
}

declare module 'node:http' {
  export interface IncomingMessage extends AsyncIterable<Buffer | string> {
    url?: string;
    method?: string;
    headers: Record<string, string | string[] | undefined>;
    socket: { remoteAddress?: string };
    readableEnded: boolean;
    destroyed: boolean;
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    once(event: 'end' | 'error' | 'close', listener: (...args: unknown[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    resume(): this;
    pause(): this;
    destroy(error?: Error): this;
  }

  export interface ServerResponse {
    headersSent: boolean;
    writeHead(statusCode: number, headers?: Record<string, string>): this;
    end(chunk?: string | Buffer): this;
    once(event: 'finish' | 'close', listener: () => void): this;
  }

  export interface Server {
    listen(port: number, hostname?: string, backlogOrCallback?: (() => void) | number, callback?: () => void): this;
    close(callback?: (err?: Error) => void): this;
    closeAllConnections(): void;
    address(): { port: number; address: string; family: string } | string | null;
  }

  export function createServer(
    requestListener: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  ): Server;
}
