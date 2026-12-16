import { z } from 'zod';

import { sha256Hex } from '../infra/hash.js';

const recoveryEvidenceVersion = 'v2';
/** Derived from the generation so a build never opens a generation it cannot decode. */
export const recoveryEvidenceFile = `recovery-evidence.${recoveryEvidenceVersion}.jsonl`;
const recoveryDecoder = 'retained-current-1';

/** A file identity that could not be read. It must never be treated as equal to another, even to itself. */
export const UNOBSERVABLE_STAMP = 'unobservable';
export const ABSENT_STAMP = 'absent';

const ordinalSchema = z.number().int().safe().nonnegative();
const headerSchema = z.object({
  kind: z.literal('evidence'),
  version: z.literal(recoveryEvidenceVersion),
  decoder: z.literal(recoveryDecoder),
  fingerprint: z.string(),
  jobsRoot: z.string(),
  epochKey: z.string(),
  certificate: z.string(),
});
const jobClaimSchema = z.object({
  jobId: z.string(),
  seq: ordinalSchema,
  retained: ordinalSchema,
  dependency: z.string(),
  certifiable: z.boolean(),
  stamp: z.string(),
});
const claimSchema = z.discriminatedUnion('kind', [
  jobClaimSchema.extend({ kind: z.literal('job') }),
  z.object({ kind: z.literal('restamp'), jobId: z.string(), from: z.string(), to: z.string() }),
  z.object({ kind: z.literal('foreign'), file: z.string(), stamp: z.string() }),
]);

export type JobRecoveryClaim = z.infer<typeof jobClaimSchema>;
type RecoveryClaim = z.infer<typeof claimSchema>;

export type RecoveryEvidence = Readonly<{
  jobs: ReadonlyMap<string, JobRecoveryClaim>;
  foreign: ReadonlyMap<string, string>;
}>;

export type RecoveryEvidenceScope = Readonly<{
  fingerprint: string | null;
  jobsRoot: string;
  epochKey: string;
  certificate: string;
}>;

export function identifiesRecord(stamp: string): boolean {
  return stamp !== UNOBSERVABLE_STAMP && stamp !== ABSENT_STAMP;
}

function encodeLine(value: object): string {
  return `${JSON.stringify({ digest: sha256Hex(JSON.stringify(value)), ...value })}\n`;
}

function decodeLine(line: string): unknown {
  try {
    const { digest, ...value } = JSON.parse(line) as Record<string, unknown>;
    return digest === sha256Hex(JSON.stringify(value)) ? value : null;
  } catch {
    return null;
  }
}

export function encodeRecoveryClaim(claim: RecoveryClaim): string {
  return encodeLine(claim);
}

export function encodeRecoveryEvidence(scope: RecoveryEvidenceScope, evidence: RecoveryEvidence): string {
  return [
    encodeLine({ kind: 'evidence', version: recoveryEvidenceVersion, decoder: recoveryDecoder, ...scope }),
    ...[...evidence.jobs.values()]
      .filter((claim) => identifiesRecord(claim.stamp))
      .map((claim) => encodeRecoveryClaim({ kind: 'job', ...claim })),
    ...[...evidence.foreign].map(([file, stamp]) => encodeRecoveryClaim({ kind: 'foreign', file, stamp })),
  ].join('');
}

/**
 * A claim holds only while its stamp and journal position still match, so dropping an unreadable line can cost a
 * verification but can never make a changed job look unchanged. No claim kind may be added for which that is false.
 */
export function decodeRecoveryEvidence(
  raw: string,
  scope: RecoveryEvidenceScope,
): (RecoveryEvidence & { droppedLines: number }) | null {
  const [first, ...lines] = raw.split('\n');
  const header = headerSchema.safeParse(decodeLine(first));
  if (
    !header.success ||
    header.data.fingerprint !== scope.fingerprint ||
    header.data.jobsRoot !== scope.jobsRoot ||
    header.data.epochKey !== scope.epochKey ||
    header.data.certificate === UNOBSERVABLE_STAMP ||
    header.data.certificate !== scope.certificate
  )
    return null;
  const jobs = new Map<string, JobRecoveryClaim>();
  const foreign = new Map<string, string>();
  let droppedLines = 0;
  for (const line of lines) {
    if (line === '') continue;
    const claim = claimSchema.safeParse(decodeLine(line));
    if (!claim.success) {
      droppedLines += 1;
      continue;
    }
    if (claim.data.kind === 'job') {
      const { kind: _kind, ...job } = claim.data;
      jobs.set(job.jobId, job);
    } else if (claim.data.kind === 'foreign') foreign.set(claim.data.file, claim.data.stamp);
    else {
      const job = jobs.get(claim.data.jobId);
      if (job?.stamp === claim.data.from) jobs.set(job.jobId, { ...job, stamp: claim.data.to });
    }
  }
  return { jobs, foreign, droppedLines };
}
