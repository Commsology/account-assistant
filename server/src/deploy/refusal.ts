/** A request the server will not carry out. The message is safe to show to the model and the user. */
export class DeployRefusal extends Error {
  constructor(
    message: string,
    /** Set when required inputs are missing. */
    public readonly missing?: string[],
    /** What kind of refusal this is, for callers that map it to a status. */
    public readonly code: 'not_found' | 'busy' | 'invalid' | 'state' | 'unavailable' = 'invalid',
    /** 'profile': a cluster server type that ROVS does not offer. */
    public readonly kind?: 'profile',
  ) {
    super(message);
    this.name = 'DeployRefusal';
  }
}
