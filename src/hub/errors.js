/** An error whose message is meant for the person or agent on the other end. */
export class HubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
