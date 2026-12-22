/** Every error the SDK throws on purpose. `code` is stable; `message` is for people. */
export class ConnectError extends Error {
  constructor(
    public code: string,
    message: string,
    public status?: number,
    public body?: unknown,
  ) {
    super(message);
    this.name = "ConnectError";
  }
}

/** The person ended the app's access (or it ended): the tokens are gone, the cache is read-only. */
export class EndedError extends ConnectError {
  constructor(public reason: string) {
    super("ended", `Parachute access ended (${reason}); sign in again`);
    this.name = "EndedError";
  }
}
