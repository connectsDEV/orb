import { createRoomClient, type Authority } from '@bagle/room';
import { createEntityBinding, type EntityCollection } from '@bagle/room/entities';
import type { GameResults } from '@bagle/room/node';

type Wagon = { track: number; routingCode: string; controller: Authority | null };
type Public = EntityCollection<string, { track: number }>;
type Private = EntityCollection<string, { routingCode: string }>;
type Move = { entityId: string; track: number };

const binding = createEntityBinding({
  controllerOf: (wagon: Wagon) => wagon.controller,
  publicState: wagon => ({ track: wagon.track }),
  privateState: wagon => ({ routingCode: wagon.routingCode }),
});

export function projectGame(wagons: ReadonlyMap<string, Wagon>, viewer: Authority | null) {
  const view = binding.project(wagons, viewer);
  const publicView: Public = view.public;
  const privateView: Private | null = view.private;
  return { public: publicView, private: privateView, choices: [], deadlineMs: null, decisionId: null } satisfies GameResults['project'];
}

export function controlledTrack(wagons: ReadonlyMap<string, Wagon>, id: string, authority: Authority) {
  const track: number | undefined = binding.controlled(wagons, id, authority)?.track;
  return track;
}

export async function drawWagons(url: string, token: string) {
  const client = createRoomClient<Public, Private, Move>({ url, token });
  // Once admitted, replace the view with the complete snapshot rather than merging stale rows.
  const { result } = await client.request('snapshot', {});
  return new Map(result.public.entities.map(({ id, state }) => [id, state.track]));
}
