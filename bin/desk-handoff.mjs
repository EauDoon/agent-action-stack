import { RUN_HANDOFF_SCHEMA } from "./desk-run-handoff.mjs";
import { choiceProvenance, verifyChoice } from "./desk-reconciliation.mjs";

export const HANDOFF_SCHEMA = "agent-action-stack.attested-handoff/v1";
export const HANDOFF_BYTES = 16 * 1024 * 1024;
export const PACKET_BYTES = 2 * 1024 * 1024 + 8192;
const MAX_PACKETS = 64;

export function requireExactTip(state, checkpoint) {
  if (state.id !== checkpoint.id || state.rev !== checkpoint.rev || state.head !== checkpoint.head) {
    throw new Error("Working history differs from the independently retained final checkpoint.");
  }
}

// Replay has already checked the selected head against each containing journal.
// Match every assertion, even repeated references encountered in different branches.
export function collectEvidence(state, loadPacket) {
  const pending = [...(state.choice_provenance ?? [])], packets = Object.create(null);
  const verified = new Map();
  let bytes = 0;
  while (pending.length) {
    const record = pending.pop();
    const receipt = record.receipt;
    let proven = verified.get(receipt);
    if (!proven) {
      if (verified.size >= MAX_PACKETS) throw new Error("Handoff exceeds its 64-packet limit.");
      const packet = loadPacket(receipt);
      if (!packet) throw new Error("Missing choice evidence for receipt " + receipt + ".");
      const size = Buffer.byteLength(JSON.stringify(packet)) + 1;
      bytes += size;
      if (size > PACKET_BYTES || bytes > HANDOFF_BYTES) throw new Error("Choice evidence exceeds the handoff byte limit.");
      const anchor = { id: state.id, rev: record.anchor_rev, head: record.anchor };
      const choice = verifyChoice(packet, anchor, receipt);
      proven = choiceProvenance(choice, anchor);
      verified.set(receipt, proven);
      packets[receipt] = packet;
      for (const branch of [choice.selected, choice.alternate]) {
        pending.push(...(branch.state.choice_provenance ?? []));
      }
    }
    if (Object.keys(proven).some(key => record[key] !== proven[key])) {
      throw new Error("Recorded provenance conflicts with choice evidence for receipt " + receipt + ".");
    }
  }
  return packets;
}

export function makeArchive(history, packets, runs) {
  const archive = runs === undefined ? { schema: HANDOFF_SCHEMA, id: history.id, history, packets }
    : { schema: RUN_HANDOFF_SCHEMA, id: history.id, history, packets, runs };
  if (Buffer.byteLength(JSON.stringify(archive)) + 1 > HANDOFF_BYTES) throw new Error("Handoff exceeds 16 MiB.");
  return archive;
}
