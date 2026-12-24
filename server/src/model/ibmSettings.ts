/** Where the `ibm` model sends its questions, and the settings that say so. Pure: no network, no other app modules. */
/** The only host the inference key is ever sent to. Only the project part of the address can be set. */
export const IBM_INFERENCE_HOST = 'us-east.rhai.ibm.com';
export const DEFAULT_IBM_MODEL = 'llama-3-3-70b-instruct';

export type InferenceSettings = { project: string; model: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_ID = /^[a-z0-9.-]+$/;

export const INFERENCE_PROJECT_MISSING = 'AA_IBM_INFERENCE_PROJECT is not set. Set it to the project ID of your IBM Cloud inference project.';

/** The project ID and model ID from the two settings. A project that is not a UUID or a model with odd characters is refused. */
export function parseInferenceSettings(project: string | undefined, model: string | undefined): { ok: true; settings: InferenceSettings } | { ok: false; error: string } {
  if (!project) return { ok: false, error: INFERENCE_PROJECT_MISSING };
  if (!UUID.test(project)) return { ok: false, error: 'AA_IBM_INFERENCE_PROJECT must be a project ID (a UUID such as 0b8f6a52-1c3d-4e7a-9f21-3a5c7d9e1b44).' };
  const id = model || DEFAULT_IBM_MODEL;
  if (!MODEL_ID.test(id)) return { ok: false, error: 'AA_IBM_INFERENCE_MODEL may use only lower-case letters, digits, dots and dashes.' };
  return { ok: true, settings: { project, model: id } };
}

export function inferenceBaseUrl(project: string): string {
  if (!UUID.test(project)) throw new Error('The IBM Cloud inference project must be a UUID.');
  return `https://${IBM_INFERENCE_HOST}/v1/projects/${project}/inference`;
}
