import type { Authority, RoomClient } from '@bagle/room';
import { createMotionTrack, type MotionDelivery, type MotionSample } from '@bagle/room/motion';

type Position = Readonly<{ x: number; z: number }>;
type Public = Readonly<{ drone: MotionSample<Position>; crates: number }>;
type Pickup = Readonly<{ itemId: string }>;
type CourierClient = RoomClient<Public, null, Pickup, Position, {}>;
type ObjectPosition = { position: { set(x: number, y: number, z: number): unknown } };

export function createDroneView(object: ObjectPosition, interpolationDelayMs = 50) {
  const track = createMotionTrack<Position>((a, b, t) => ({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t }));
  let serverTimeMs: number | undefined;
  let receivedAt = 0;
  let renderTimeMs = -Infinity;
  return {
    receive(delivery: MotionDelivery, view: Public, localTimeMs = performance.now()) {
      if (!track.push(delivery, view.drone)) return;
      serverTimeMs = delivery.serverTimeMs;
      receivedAt = localTimeMs;
    },
    render(localTimeMs = performance.now()) {
      if (serverTimeMs === undefined) return;
      renderTimeMs = Math.max(renderTimeMs, serverTimeMs + localTimeMs - receivedAt - interpolationDelayMs);
      const position = track.sample(renderTimeMs);
      if (position) object.position.set(position.x, 0, position.z);
    },
  };
}

export function sendSteering(peer: CourierClient, authority: Authority, anchor: { epoch: number; tick: number }, frame: number, value: Position) {
  return peer.request('input', { ...authority, epoch: anchor.epoch, sampleTick: anchor.tick, frame, value });
}

export function sendPickup(peer: CourierClient, authority: Authority, revision: number, key: string, choice: Pickup) {
  return peer.request('action', { ...authority, revision, key, choice });
}
