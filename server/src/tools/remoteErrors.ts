/** The local service could not be reached. The text is fixed, so the model and the user may be shown it. */
export class RemoteUnavailable extends Error {
  constructor() {
    super('The local service on this computer could not be reached. Close aa and start it again.');
    this.name = 'RemoteUnavailable';
  }
}

/** The local service answered with a failure. Its text was written by the service and holds no message from the tool. */
export class RemoteFailed extends Error {
  constructor(message: string) {
    super(message.slice(0, 200));
    this.name = 'RemoteFailed';
  }
}
