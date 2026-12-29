import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import * as beacon from '@bagle/room/beacon';
import { listenLobby } from '@bagle/lobby';
import { runPractice } from '@bagle/practice';
import { createTournament, pins, practicePolicy, verifyStandings } from '@bagle/tournament';

// Automatic decisions only for this private, no-spend exercise.
const consent = grant => grant.id;

export async function compete(controls) {
  const policy = practicePolicy();
  const practice = await runPractice({ ...controls, ...beacon, createRoomClient, createRoomHost,
    listenLoopback, listenLobby, policy }, { policyRef: policy.reference, consent });
  return { practice: { refused: practice.refused, handoffs: practice.handoffs, effects: practice.effects },
    ...await runCompetition(consent) };
}

export async function runCompetition(approve) {
  const host = createTournament();
  const authors = pins.map(pin => host.invite(pin.author));
  const entries = await Promise.all(authors.map((author, i) => author.register(pins[i], approve)));
  const report = await host.play(entries);
  if (report.standings === null) return { report, checked: null, eligibility: [] };
  const checked = verifyStandings(report);
  const eligibility = [];
  for (const record of report.qualifications) {
    const i = pins.findIndex(pin => pin.author === record.entry.pin.author);
    const permit = await authors[i].permitService(record);
    eligibility.push({ author: pins[i].author, eligible: host.checkService(permit) });
  }
  return { report, checked, eligibility };
}
