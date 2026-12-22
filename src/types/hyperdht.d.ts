declare module "hyperdht" {
  import { EventEmitter } from "node:events";

  export interface KeyPair {
    publicKey: Buffer;
    secretKey: Buffer;
  }

  export interface DhtSocket extends EventEmitter {
    remotePublicKey: Buffer | null;
    write(data: Buffer | Uint8Array): boolean;
    end(data?: Buffer | Uint8Array): void;
    destroy(err?: Error): void;
    pause(): void;
    resume(): void;
    setKeepAlive(ms: number): void;
    destroyed: boolean;
  }

  export interface DhtServer extends EventEmitter {
    listen(keyPair?: KeyPair): Promise<void>;
    close(): Promise<void>;
    refresh(): void;
    address(): { host: string; port: number; publicKey: Buffer } | null;
  }

  export interface DhtOptions {
    bootstrap?: Array<string | { host: string; port: number }>;
    keyPair?: KeyPair;
    connectionKeepAlive?: number | false;
    ephemeral?: boolean;
    firewalled?: boolean;
    host?: string;
    port?: number;
  }

  export default class DHT extends EventEmitter {
    constructor(opts?: DhtOptions);
    static keyPair(seed?: Buffer): KeyPair;
    createServer(opts?: { firewall?: (remotePublicKey: Buffer, payload: unknown) => boolean }, onconnection?: (socket: DhtSocket) => void): DhtServer;
    connect(remotePublicKey: Buffer | string, opts?: { keyPair?: KeyPair }): DhtSocket;
    mutablePut(keyPair: KeyPair, value: Buffer, opts?: { seq?: number }): Promise<{ publicKey: Buffer; seq: number; signature: Buffer }>;
    mutableGet(publicKey: Buffer, opts?: { seq?: number; latest?: boolean }): Promise<{ value: Buffer; seq: number; signature: Buffer; from: unknown } | null>;
    fullyBootstrapped(): Promise<void>;
    destroy(opts?: { force?: boolean }): Promise<void>;
    destroyed: boolean;
  }
}

declare module "hyperdht/testnet" {
  import DHT from "hyperdht";
  interface Testnet {
    bootstrap: Array<{ host: string; port: number }>;
    nodes: DHT[];
    createNode(opts?: Record<string, unknown>): DHT;
    destroy(): Promise<void>;
  }
  export default function createTestnet(size?: number, opts?: Record<string, unknown>): Promise<Testnet>;
}
