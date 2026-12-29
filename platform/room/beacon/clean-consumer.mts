import { createRoomClient } from '@bagle/room';

type PublicBoard = { completed: number };
type SeatState = { stationName: string };
type Choice = { task: 'calibrate' };
type Input = { steady: boolean };
type DirectedCalls = { calibrated: { effectId: string; stationName: string } };

// This consumer knows its own game's schemas, not host state or the Beacon example.
export function typedStation(url: string, token: string) {
  const calls: DirectedCalls['calibrated'][] = [];
  const client = createRoomClient<PublicBoard, SeatState, Choice, Input, DirectedCalls>({
    url, token,
    onEvent({ result }) {
      if (result.name === 'calibrated') {
        calls.push({ effectId: result.value.effectId, stationName: result.value.stationName });
      }
    },
  });
  return {
    client, calls,
    async station() {
      const { result } = await client.request('snapshot', {});
      return { name: result.private?.stationName ?? null, completed: result.public.completed };
    },
    calibrate(authority: { seatId: string; generation: number }, revision: number, key: string) {
      return client.request('action', { ...authority, revision, key, choice: { task: 'calibrate' } });
    },
  };
}
