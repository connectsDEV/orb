// A track belongs to one visible entity in one Room membership. Rendering never writes game state.
export function createMotionTrack(interpolate) {
  let epoch = -1;
  let sequence, segment, previousTime, previousState, latestTime, latestState;
  return Object.freeze({
    push(delivery, sample) {
      if (delivery.epoch < epoch || (delivery.epoch === epoch && delivery.sequence <= sequence)) return false;
      const time = delivery.serverTimeMs;
      if (delivery.epoch !== epoch || sample.segment !== segment) {
        previousTime = previousState = undefined;
      } else if (time > latestTime) {
        previousTime = latestTime;
        previousState = latestState;
      }
      epoch = delivery.epoch;
      sequence = delivery.sequence;
      segment = sample.segment;
      latestTime = time;
      latestState = sample.state;
      return true;
    },
    sample(renderTimeMs) {
      if (previousTime === undefined || renderTimeMs >= latestTime) return latestState;
      if (renderTimeMs <= previousTime) return previousState;
      return interpolate(previousState, latestState, (renderTimeMs - previousTime) / (latestTime - previousTime));
    },
  });
}
