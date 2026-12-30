const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const sides = ['Sun', 'Moon'];
export const definition = {
  gameId: 'last-light', definitionVersion: '1', projectId: 'last-light', buildId: 'local-1', maxInputAgeMs: 100,
  schemas: {
    public: object({ lights: { type: 'integer', minimum: 0, maximum: 7 }, active: { enum: sides }, winner: { enum: [...sides, null] } }),
    private: { type: 'null' }, choice: object({ take: { enum: [1, 2] } }), input: { type: 'null' }, events: {},
  },
  exchange({ startedAt }) {
    const board = { lights: 7, active: 'Sun', winner: null };
    const holders = new Map();
    const applied = new Set();
    const decision = () => `lights-${board.lights}`;
    function controls(memberId, authority) {
      const holder = holders.get(board.active);
      return startedAt() !== null && !board.winner && authority?.seatId === board.active &&
        holder?.memberId === memberId && holder.generation === authority.generation;
    }
    const rules = {
      membership({ change, memberId, authority }) {
        if (change === 'claim') holders.set(authority.seatId, { memberId, generation: authority.generation });
        if (change === 'leave' || change === 'revoke') {
          for (const [seat, holder] of holders) if (holder.memberId === memberId) holders.delete(seat);
        }
        return { accepted: true };
      },
      project({ memberId, authority }) {
        const active = controls(memberId, authority);
        const choices = active ? [{ take: 1 }] : [];
        if (active && board.lights > 1) choices.push({ take: 2 });
        return { public: { ...board }, private: null, choices, decisionId: active ? decision() : null, deadlineMs: null };
      },
      submit(command) {
        const { submissionId, memberId, decisionId, choice: { take } } = command;
        if (!applied.has(submissionId)) {
          if (!controls(memberId, command) || decisionId !== decision() || ![1, 2].includes(take) || take > board.lights) return { status: 'rejected' };
          board.lights -= take;
          if (!board.lights) board.winner = board.active;
          else board.active = board.active === 'Sun' ? 'Moon' : 'Sun';
          applied.add(submissionId);
        }
        return { status: 'proposed' };
      },
      lookup: ({ submissionId }) => ({ status: applied.has(submissionId) ? 'applied' : 'unknown' }),
      advance: () => ({ events: [] }),
      checkpoint: ({ tick }) => ({ checkpointId: `local-${tick}-${board.lights}`, tick }),
      restore: () => ({ restored: false }),
    };
    return ({ version, scope, messageId, op, data }) => ({ version, scope, messageId, result: rules[op](data) });
  },
};
