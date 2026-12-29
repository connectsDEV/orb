export const beacon = Object.freeze({ gameId: 'beacon', definitionVersion: '2.1' });
export const beaconBuild = Object.freeze({ projectId: 'beacon-example', buildId: 'beacon-2.1' });
const oneOf = (...values) => ({ enum: values });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const label = { type: 'string', maxLength: 64 };
const seat = oneOf('L', 'R');
const choice = oneOf('push', 'hold');
const turn = integer(1, 15);
const nullable = schema => ({ anyOf: [{ type: 'null' }, schema] });
const intentRecorded = { submissionId: { type: 'string', maxLength: 256 }, seatId: seat, turn };

const schemas = {
  public: object({ turn, resolvedTurn: integer(0, 15), position: integer(0, 8), L: label, R: label, winner: oneOf(null, 'L', 'R', 'tie') }),
  private: nullable(object({
    distanceToHome: integer(0, 8),
    intent: nullable(object({ submissionId: intentRecorded.submissionId, choice, status: oneOf('applied') })),
  })),
  choice, input: { type: 'null' }, events: { intentRecorded: object(intentRecorded) },
};

export const beaconDefinition = exchange => ({ ...beacon, ...beaconBuild, maxInputAgeMs: 100, schemas, exchange });
