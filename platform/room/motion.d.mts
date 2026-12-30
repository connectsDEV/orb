import type { Cursor, WireMeta } from './client.mjs';

export type MotionDelivery = Cursor & Pick<WireMeta, 'serverTimeMs'>;
export type MotionSample<State> = Readonly<{
  /** Game-owned counter. Increment on every teleport or controller change, even if no frame is sent then. */
  segment: number;
  state: State;
}>;

export interface MotionTrack<State> {
  /** Keep the newest snapshot from this member's Room stream. Returns false for duplicate or older deliveries. */
  push(delivery: MotionDelivery, sample: MotionSample<State>): boolean;
  /** Sample in the Room server's time domain. Holds an endpoint outside the two most recent distinct times. */
  sample(renderTimeMs: number): State | undefined;
}

/** One track per visible entity and Room membership. A new carrier epoch or motion segment snaps to the new state.
 * Treat states as immutable, including when passed to the interpolator. Discard the track on despawn or membership change.
 */
export function createMotionTrack<State>(interpolate: (from: State, to: State, alpha: number) => State): MotionTrack<State>;
