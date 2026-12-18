// The error every model provider throws. Its own file so providers and the Tin bridge
// (tin-models.ts) can share it without importing each other.

/** A failed model call. `message` is written for the person running the program. */
export class ModelError extends Error {
  status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

