// The reply contract: every call ends as a result, a refusal or a fault.
//   refusal — a verdict: the engine (a declared SQLSTATE class) or a named rule of ours said no.
//   fault   — no verdict was reached. Never a judgment about the data.
// Which one it is comes from structure only: the SQLSTATE, or the rule's name. Message
// text is never inspected.

export type Result<T> = { outcome: 'result'; door: string; data: T; text?: string };
export type Refusal = {
  outcome: 'refusal'; door: string; sqlstate?: string; class?: string; policy?: string;
  message: string; cure?: string; detail?: string; text: string;
};
export type Fault = {
  outcome: 'fault'; door: string; sqlstate?: string;
  message: string; hint?: string; detail?: string; text: string;
};
export type Outcome<T = unknown> = Result<T> | Refusal | Fault;

/** A refusal of ours: an ordering rule, an argument check, a budget. Carries the rule's name. */
export class PolicyRefusal extends Error {
  constructor(message: string, readonly policy: string, readonly cure?: string) {
    super(message);
  }
}

const REFUSAL_CLASSES: Record<string, string> = {
  '0A': 'feature_not_supported', '22': 'invalid_input', '2B': 'dependent_objects',
  '42': 'undefined_or_conflict', '54': 'limit_exceeded', '55': 'prerequisite_state',
};
// Code-level labels where the class label would mislead.
const REFUSAL_CODES: Record<string, string> = {
  '42501': 'insufficient_privilege', '42704': 'undefined_object', '42710': 'duplicate_object',
  '55P03': 'lock_not_available', '54000': 'program_limit_exceeded', '0A000': 'feature_not_supported',
  '22023': 'invalid_parameter_value', '22021': 'character_not_in_repertoire', '22P05': 'untranslatable_character',
};

type PgLike = { code?: unknown; message?: unknown; hint?: unknown; detail?: unknown };
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const line = (k: string, v: string | undefined) => (v ? `${k.padEnd(10)}${v}\n` : '');

export function toOutcome(e: unknown, door: string): Refusal | Fault {
  if (e instanceof PolicyRefusal) {
    const text = `REFUSED   ${e.policy}\n${e.message}\n${line('cure', e.cure)}${line('door', door)}`;
    return { outcome: 'refusal', door, policy: e.policy, message: e.message, ...(e.cure ? { cure: e.cure } : {}), text };
  }
  const err = (e ?? {}) as PgLike;
  const code = typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) ? err.code : undefined;
  const cls = code?.slice(0, 2);
  const message = str(err.message) ?? String(e);
  const hint = str(err.hint);
  const detail = str(err.detail);
  if (code && cls && cls !== 'XX' && REFUSAL_CLASSES[cls]) {
    const label = REFUSAL_CODES[code] ?? REFUSAL_CLASSES[cls];
    const text = `REFUSED   ${label} · SQLSTATE ${code}\n${message}\n${line('detail', detail)}${line('cure', hint)}${line('door', door)}`;
    return {
      outcome: 'refusal', door, sqlstate: code, class: label, message,
      ...(hint ? { cure: hint } : {}), ...(detail ? { detail } : {}), text,
    };
  }
  const text = `FAULT     no verdict was reached${code ? ` · SQLSTATE ${code}` : ''}\n${message}\n${line('detail', detail)}${line('hint', hint)}${line('door', door)}`;
  return {
    outcome: 'fault', door, ...(code ? { sqlstate: code } : {}), message,
    ...(hint ? { hint } : {}), ...(detail ? { detail } : {}), text,
  };
}

export const result = <T>(door: string, data: T, text?: string): Result<T> =>
  ({ outcome: 'result', door, data, ...(text ? { text } : {}) });
