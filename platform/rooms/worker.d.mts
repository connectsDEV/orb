import type { Scope } from '../room/client.mjs';
import type { GameBinding } from '../room/node.mjs';

type MaybePromise<T> = T | Promise<T>;
export type RoomOriginPolicy = Readonly<{ mode: 'loopback' | 'disabled' }> | Readonly<{
  mode: 'bound'; serverOrigin: string; browserOrigins?: readonly string[];
}>;
export type RoomGrant = Readonly<{
  role: 'host' | 'game' | 'participant'; principal: string; expiresAtMs: number;
}>;

export interface TrustedRoomGame {
  definition: GameBinding;
  /** Next absolute UTC deadline or null while idle. The harness still enforces cutoffs and commits. */
  nextWake(now: Readonly<{ tick: number; serverTimeMs: number }>): MaybePromise<number | null>;
}

type Options<Env, ObjectContext> = Readonly<{
  originPolicy(env: Env): RoomOriginPolicy;
  /** Verify purpose and exact project/build/room before returning a grant. Tokens must not enter game state. */
  authenticate(token: string, scope: Scope, env: Env, objectContext?: ObjectContext): MaybePromise<RoomGrant | null>;
  openGame(scope: Scope, env: Env, objectContext: ObjectContext): MaybePromise<TrustedRoomGame>;
  graceMs?: number;
  idleMs?: number;
  exchangeTimeoutMs?: number;
  maxSockets?: number;
  maxQueue?: number;
}>;
type PartyRooms<Env, ObjectContext, EdgeContext> = {
  RoomServer: new (context: ObjectContext, env: Env) => object;
  fetch(request: Request, env: Env, ctx: EdgeContext): Promise<Response>;
};

/** Instantiate from build-reviewed code. Never give untrusted games access to this factory's context. */
export function createPartyRooms<Env = unknown, ObjectContext = unknown, EdgeContext = unknown>(
  options: Options<Env, ObjectContext>,
): PartyRooms<Env, ObjectContext, EdgeContext>;

export function createBoundPartyRooms<Env = unknown, ObjectContext = unknown, EdgeContext = unknown>(
  options: Omit<Options<Env, ObjectContext>, 'originPolicy'> & { serverOrigin: string; browserOrigins?: readonly string[] },
): PartyRooms<Env, ObjectContext, EdgeContext>;
