import { IBM_KEY_REJECTED } from '../model/keyMessages.js';

/** IBM Cloud refused the key. The message is safe to show to the user. */
export class KeyRejectedError extends Error {
  constructor() {
    super(IBM_KEY_REJECTED);
  }
}

/** An IBM Cloud call failed for a reason other than the key. Carries no upstream detail. */
export class UpstreamError extends Error {
  constructor(public readonly status: number) {
    super('IBM Cloud could not be reached.');
  }
}

/** What an IBM Cloud call did. Never holds a key or token. */
export type ApiCall = { method: 'GET' | 'POST' | 'DELETE'; url: string; status: number };

/** A read call failed. The message holds the status only: no key, token or upstream body. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly call: ApiCall,
  ) {
    super(`IBM Cloud call failed with status ${status}.`);
  }
}

/** IBM Cloud answered 200 but its body says it did not make the change (the Tagging API does this per resource). */
export class ChangeRefusedError extends Error {
  constructor(public readonly call: ApiCall) {
    super('IBM Cloud refused the change.');
  }
}

/** The caller's abort signal fired. Not a failure of IBM Cloud; never retried. */
export class AbortedError extends Error {
  constructor() {
    super('The request was aborted.');
  }
}
