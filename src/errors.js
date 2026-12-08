export class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function errorCode(error) {
  return error instanceof RequestError ? error.code : "agent_unavailable";
}
